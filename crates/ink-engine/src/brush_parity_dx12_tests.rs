//! Comprehensive Headless DX12 Brush Pipeline & Tile-Boundary Visual Parity Tests
//! plus End-to-End WinTab / Windows Ink / Mouse / Navigation Input Handoff Tests.
//!
//! Exercises EVERY brush execution mode across the `256×256` tile boundary
//! (`x = 128..384, y = 128..384` crossing both `x = 256` and `y = 256` seams),
//! followed by GPU commit + `apply_gpu_committed_tiles` + `regenerate_layer_mipmaps` +
//! CoW `undo` + `redo`:
//!   1. G-Pen (`Stamp`, analytical, pressure taper, `sharp_corners = true`)
//!   2. Real G-Pen (`Stamp`, textured tip + random rotation)
//!   3. Textured Pen (`CspBrushCombineMode::CompareDensity`)
//!   4. Darken tip-blend (`CspBlendTipsMode::Darken`)
//!   5. Rough Pen (`Ribbon` continuous mesh)
//!   6. Watercolor (`wet_edge > 0` + `paper_texture` across tile boundary)
//!   7. Dual Brush (primary + secondary combine)
//!   8. ColorMixingStamp (`color_mixing = true`)
//!   9. NaturalPaint (`BristleRibbon` + `Impasto` 3D relief lighting)
//!  10. Eraser + AlphaLock + LayerMask painting + Selection clipped stroke

use crate::brush::{
    BristleProfilePreset, BristleSettings, BrushRenderMode, BrushTextureKind,
    CspAngleDynamicsMode, CspBlendTipsMode, CspBrushCombineMode, CspDualBrushConfig,
    CspPaperTextureMode, DualBrushCompositeMode, ImpastoSettings, NativeBrushConfig,
    NaturalMixingMode, NaturalPaintSettings, RibbonRepeatMode, StrokeDabEmitter,
};
use crate::clock;
use crate::compositor::{CompositorDisplayConfig, FlattenOptions};
use crate::document::{CanvasColorMode, CanvasDimensions, Document, ImpastoLayerLight};
use crate::engine::{EngineConfig, EngineHandle};
use crate::gpu::GpuRenderer;
use crate::natural_paint::{BristleRibbonSimulator, RibbonMeshBuilder};
use crate::selection::{SelectionCombineMode, SparseSelectionMask};
use crate::stroke::{
    polyline_to_bezier_segments, NativeStrokePipeline, StrokePipelineConfig, StrokePoint,
};
use crate::tiles::{RectI32, SparseLayerGrid, TileCoord, TileData, TileFormat, TileKind, TILE_SIZE};
use crate::types::{
    CameraState, CursorConfig, EngineCommand, EngineEvent, NativeInputSample, NativeNavEvent,
    NativeNavGesture, SurfaceTarget, ViewportRect,
};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

const DOC_W: u32 = 512;
const DOC_H: u32 = 512;

fn make_headless_renderer(w: u32, h: u32) -> Option<GpuRenderer> {
    match GpuRenderer::new(
        SurfaceTarget::Headless {
            width: w,
            height: h,
        },
        DOC_W,
        DOC_H,
    ) {
        Ok(r) => Some(r),
        Err(err) => {
            eprintln!("Skipping headless DX12 parity test (no DX12 adapter): {err}");
            None
        }
    }
}

fn make_parity_doc(id: &str) -> Document {
    let mut doc = Document::new_blank(
        id,
        id,
        CanvasDimensions {
            width: DOC_W,
            height: DOC_H,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "transparent",
        60.0,
        50,
    );
    // Keep only the primary transparent raster drawing layer for exact byte-for-byte checks.
    doc.layers
        .retain(|l| !Document::is_background_layer_id(&l.meta.id));
    if doc.layers.is_empty() {
        let _ = doc.add_layer(
            crate::document::LayerNodeMeta::new_raster("layer-1", "Layer 1"),
            None,
            true,
            false,
        );
    }
    let lid = doc.layers[0].meta.id.clone();
    doc.active_layer_id = Some(lid);
    doc
}

fn read_full_layer_rgba8(doc: &Document, layer_id: &str) -> Vec<u8> {
    let layer = doc.layer(layer_id).expect("layer exists");
    let mut out = vec![0u8; (DOC_W * DOC_H * 4) as usize];
    for y in 0..DOC_H as i32 {
        for x in 0..DOC_W as i32 {
            let px = layer.grid.get_pixel_rgba8(x, y, None);
            let off = ((y as u32 * DOC_W + x as u32) * 4) as usize;
            out[off..off + 4].copy_from_slice(&px);
        }
    }
    out
}

fn read_full_mask_u8(doc: &Document, layer_id: &str) -> Vec<u8> {
    let layer = doc.layer(layer_id).expect("layer exists");
    let mut out = vec![layer.grid.mask_default_value; (DOC_W * DOC_H) as usize];
    for (&coord, tile) in &layer.grid.mask_tiles {
        let raw = tile.materialize_raw(None).expect("materialize mask tile");
        for ly in 0..TILE_SIZE {
            let y = coord.ty * TILE_SIZE as i32 + ly as i32;
            if y < 0 || y >= DOC_H as i32 {
                continue;
            }
            for lx in 0..TILE_SIZE {
                let x = coord.tx * TILE_SIZE as i32 + lx as i32;
                if x < 0 || x >= DOC_W as i32 {
                    continue;
                }
                out[(y as u32 * DOC_W + x as u32) as usize] = raw[ly * TILE_SIZE + lx];
            }
        }
    }
    out
}

fn read_full_impasto_f32(doc: &Document, layer_id: &str) -> Vec<f32> {
    let layer = doc.layer(layer_id).expect("layer exists");
    let mut out = vec![0.0f32; (DOC_W * DOC_H) as usize];
    for y in 0..DOC_H as i32 {
        for x in 0..DOC_W as i32 {
            out[(y as u32 * DOC_W + x as u32) as usize] =
                layer.grid.get_impasto_height_f32(x, y, None);
        }
    }
    out
}

/// Checks every stored tile (raster + impasto) in `grid` for finite non-NaN/Inf data.
fn assert_no_nan_or_inf_in_grid(grid: &SparseLayerGrid, label: &str) {
    for (&coord, tile) in &grid.tiles {
        if let crate::tiles::TileStorage::SolidColor { rgba16f, .. } = tile.storage {
            for bits in rgba16f {
                let v = half::f16::from_bits(bits).to_f32();
                assert!(
                    v.is_finite(),
                    "[{label}] non-finite solid rgba16f value {v} at tile {coord:?}"
                );
            }
        } else if tile.format == TileFormat::Rgba16Float {
            let raw = tile.materialize_raw(None).expect("materialize 16f tile");
            for chunk in raw.chunks_exact(2) {
                let v = half::f16::from_bits(u16::from_le_bytes([chunk[0], chunk[1]])).to_f32();
                assert!(
                    v.is_finite(),
                    "[{label}] non-finite Rgba16Float pixel {v} at tile {coord:?}"
                );
            }
        }
    }
    for (&coord, tile) in &grid.impasto_tiles {
        let raw = tile.materialize_raw(None).expect("materialize impasto tile");
        for chunk in raw.chunks_exact(2) {
            let v = half::f16::from_bits(u16::from_le_bytes([chunk[0], chunk[1]])).to_f32();
            assert!(
                v.is_finite(),
                "[{label}] non-finite R16Float impasto pixel {v} at tile {coord:?}"
            );
        }
    }
}

/// Counts pixels in `rect` whose RGBA8 differs from `base_rgba` (or alpha > 0 when blank).
fn count_changed_pixels_in_rect(
    before: &[u8],
    after: &[u8],
    x0: u32,
    y0: u32,
    x1: u32,
    y1: u32,
) -> usize {
    let mut count = 0usize;
    for y in y0.min(DOC_H)..y1.min(DOC_H) {
        for x in x0.min(DOC_W)..x1.min(DOC_W) {
            let off = ((y * DOC_W + x) * 4) as usize;
            if before[off..off + 4] != after[off..off + 4] {
                count += 1;
            }
        }
    }
    count
}

/// Asserts:
/// 1. Non-zero inked/changed pixels on BOTH sides of the `x = 256` tile seam (including
///    adjacent strips `[248..256)` and `[256..264)` right across the boundary).
/// 2. Zero unexplained empty `64×64` windows along the diagonal stroke `(128,128) -> (384,384)`.
/// 3. Non-empty tiles on BOTH sides of `x = 256` (no dropped `256×256` tile).
fn assert_tile_boundary_continuity_rgba(
    label: &str,
    before: &[u8],
    after: &[u8],
    window_centers: &[(u32, u32)],
) {
    let left_half = count_changed_pixels_in_rect(before, after, 128, 128, 256, 384);
    let right_half = count_changed_pixels_in_rect(before, after, 256, 128, 384, 384);
    assert!(
        left_half > 0,
        "[{label}] Expected non-zero inked/modified pixels on left side of x=256 tile seam"
    );
    assert!(
        right_half > 0,
        "[{label}] Expected non-zero inked/modified pixels on right side of x=256 tile seam"
    );

    // Check immediate seam neighborhood [248..256) and [256..264) around y=256
    let seam_left = count_changed_pixels_in_rect(before, after, 240, 232, 256, 280);
    let seam_right = count_changed_pixels_in_rect(before, after, 256, 232, 272, 280);
    assert!(
        seam_left > 0 && seam_right > 0,
        "[{label}] Tile seam gap detected at x=256 (left={seam_left}, right={seam_right})"
    );

    // Verify every 64x64 window along the stroke has modified pixels (zero 64x64/256x256 gaps)
    for &(cx, cy) in window_centers {
        let x0 = cx.saturating_sub(32);
        let y0 = cy.saturating_sub(32);
        let x1 = (cx + 32).min(DOC_W);
        let y1 = (cy + 32).min(DOC_H);
        let changed = count_changed_pixels_in_rect(before, after, x0, y0, x1, y1);
        assert!(
            changed > 0,
            "[{label}] Unexplained empty 64x64 gap centered at ({cx}, {cy}) along stroke!"
        );
    }
}

/// Builds diagonal stroke points from `(128, 128)` to `(384, 384)` crossing both `x = 256` and `y = 256`.
fn make_diagonal_seam_points(
    count: usize,
    base_size: f32,
    taper_pressure: bool,
) -> Vec<StrokePoint> {
    let mut pts = Vec::with_capacity(count);
    for i in 0..count {
        let t = if count <= 1 {
            0.0
        } else {
            i as f64 / (count - 1) as f64
        };
        let pressure = if taper_pressure {
            (0.2 + 0.8 * (t * std::f64::consts::PI).sin() as f32).clamp(0.15, 1.0)
        } else {
            0.85
        };
        pts.push(StrokePoint {
            x: 128.0 + 256.0 * t,
            y: 128.0 + 256.0 * t,
            pressure,
            width: base_size * (0.35 + 0.65 * pressure),
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            velocity: 0.4,
            timestamp_ms: 100.0 + i as f64 * 4.0,
            is_corner: false,
        });
    }
    pts
}

/// Runs a Stamp or Ribbon brush stroke through the full GPU pipeline:
/// begin -> stamp -> commit -> apply_gpu_committed_tiles -> record_stroke_deltas ->
/// regenerate_layer_mipmaps -> render_document_flattened -> zoom-0.25 viewport render ->
/// CoW undo -> exact byte-for-byte check -> CoW redo -> exact byte-for-byte check.
fn verify_stamp_or_ribbon_parity(
    renderer: &mut GpuRenderer,
    label: &str,
    brush: NativeBrushConfig,
    pts: &[StrokePoint],
    base_fill_rect: Option<(RectI32, [u8; 4])>,
    alpha_locked: bool,
    selection: Option<SparseSelectionMask>,
    window_centers: &[(u32, u32)],
) -> (Vec<u8>, Vec<u8>) {
    let mut doc = make_parity_doc(&format!("parity-{label}"));
    let doc_id = doc.id.clone();
    let layer_id = doc.active_layer_id.clone().expect("active layer");

    if let Some((rect, rgba)) = base_fill_rect {
        let mut pixels = vec![0u8; (rect.width * rect.height * 4) as usize];
        for px in pixels.chunks_exact_mut(4) {
            px.copy_from_slice(&rgba);
        }
        let layer = doc.layer_mut(&layer_id).unwrap();
        let _ = layer.grid.write_rgba8_rect(&pixels, rect, 128, None);
        layer.meta.alpha_locked = Some(alpha_locked);
    }
    doc.selection = selection;

    renderer.sync_document(&mut doc, None).expect("initial sync");
    let before_bytes = read_full_layer_rgba8(&doc, &layer_id);

    // Snapshot CoW before tiles
    let before_tiles: HashMap<TileCoord, Option<Arc<TileData>>> = {
        let layer = doc.layer(&layer_id).unwrap();
        let mut map = HashMap::new();
        for ty in 0..2 {
            for tx in 0..2 {
                let c = TileCoord::new(tx, ty);
                map.insert(c, layer.grid.tiles.get(&c).cloned());
            }
        }
        map
    };

    if brush.is_ribbon_brush() {
        let (tw, th, sub_c) = renderer.resolve_ribbon_tip_dims(&brush);
        let mut rb = RibbonMeshBuilder::new(tw, th, sub_c, 0xA1B2_C3D4);
        let mut verts = Vec::with_capacity(512);
        rb.push_points(pts, &brush, &mut verts);
        rb.finish(&brush, &mut verts);
        assert!(!verts.is_empty(), "[{label}] RibbonMeshBuilder must emit vertices");

        renderer.begin_gpu_stroke(DOC_W, DOC_H, false, brush.clone(), [0.0, 0.0]);
        let _ = renderer.stamp_gpu_ribbon_vertices(&verts, &[], false);
    } else {
        let (tip_count, tip_aspect) = renderer.resolve_brush_tip_metrics(&brush);
        let mut primary = StrokeDabEmitter::new(brush.clone(), 0x1122_3344, tip_count, tip_aspect);
        let mut secondary = brush.build_secondary_brush_config().map(|sc| {
            let (sc_n, sc_a) = renderer.resolve_brush_tip_metrics(&sc);
            StrokeDabEmitter::new(sc, 0x5566_7788, sc_n, sc_a)
        });
        let rand_off = primary.stroke_grain_offset;
        renderer.begin_gpu_stroke(DOC_W, DOC_H, false, brush.clone(), rand_off);

        let segs = polyline_to_bezier_segments(pts, 0.0);
        let mut p_dabs = Vec::with_capacity(512);
        let mut s_dabs = Vec::with_capacity(512);
        if let Some(first) = pts.first() {
            primary.emit_initial_point(first, None, 0.0, &mut p_dabs);
            if let Some(ref mut se) = secondary {
                se.emit_initial_point(first, None, 0.0, &mut s_dabs);
            }
        }
        for seg in &segs {
            primary.emit_segment(seg, None, 0.0, &mut p_dabs);
            if let Some(ref mut se) = secondary {
                se.emit_segment(seg, None, 0.0, &mut s_dabs);
            }
        }
        assert!(!p_dabs.is_empty(), "[{label}] primary emitter must emit dabs");
        let _ = renderer.stamp_gpu_stroke_dabs(&p_dabs, &s_dabs);
    }

    let committed = {
        let layer = doc.layer(&layer_id).unwrap();
        renderer
            .commit_gpu_stroke_to_layer_with_selection(
                &doc_id,
                &layer_id,
                &layer.grid,
                doc.selection.as_ref(),
                None,
                alpha_locked,
                false,
            )
            .expect("commit_gpu_stroke_to_layer_with_selection")
    };
    assert!(
        !committed.tiles.is_empty(),
        "[{label}] GPU commit must touch at least one tile"
    );

    let deltas = {
        let layer = doc.layer_mut(&layer_id).unwrap();
        let (deltas, cleared) = layer.grid.apply_gpu_committed_tiles(
            &layer_id,
            committed.tiles,
            &before_tiles,
            128,
        );
        renderer.regenerate_layer_mipmaps(&doc_id, &layer_id, &mut layer.grid, &cleared, None);
        assert_no_nan_or_inf_in_grid(&layer.grid, label);
        deltas
    };
    renderer.clear_live_stroke();
    assert!(!deltas.is_empty(), "[{label}] CoW deltas must be non-empty");
    doc.record_stroke_deltas(&layer_id, "brush", label, deltas, Some("local".into()), None);

    // Exercise GPU flatten & mipmap viewport presentation to verify zero DX12 validation/render failures
    let (fw, fh, flat_after) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .expect("GPU flatten after stroke");
    assert_eq!((fw, fh), (DOC_W, DOC_H));
    assert_eq!(flat_after.len(), (DOC_W * DOC_H * 4) as usize);

    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 256,
        height_px: 256,
        dpr: 1.25,
    };
    let cam = CameraState {
        pan_x: 102.4,
        pan_y: 102.4,
        zoom: 0.25,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    };
    let _ = renderer.render_document_frame(
        &doc,
        None,
        &CompositorDisplayConfig::default(),
        &vp,
        &cam,
        &[],
        false,
        false,
        &CursorConfig::default(),
        None,
        true,
    );

    let after_bytes = read_full_layer_rgba8(&doc, &layer_id);
    assert_tile_boundary_continuity_rgba(label, &before_bytes, &after_bytes, window_centers);

    // CoW Undo -> must restore original base/blank layer byte-for-byte
    doc.undo();
    renderer.sync_document(&mut doc, None).expect("sync after undo");
    let undone_bytes = read_full_layer_rgba8(&doc, &layer_id);
    assert_eq!(
        undone_bytes, before_bytes,
        "[{label}] CoW Undo must restore original layer byte-for-byte"
    );

    // CoW Redo -> must restore exact committed stroke byte-for-byte
    doc.redo();
    renderer.sync_document(&mut doc, None).expect("sync after redo");
    let redone_bytes = read_full_layer_rgba8(&doc, &layer_id);
    assert_eq!(
        redone_bytes, after_bytes,
        "[{label}] CoW Redo must restore committed stroke byte-for-byte"
    );

    renderer.tile_pool_mut().invalidate_document(&doc_id);
    (before_bytes, after_bytes)
}

#[test]
fn test_all_10_brush_pipelines_tile_boundary_visual_parity_and_cow_undo_redo() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(256, 256) else {
        return;
    };

    let diag_windows: &[(u32, u32)] = &[
        (160, 160),
        (208, 208),
        (256, 256),
        (304, 304),
        (352, 352),
    ];

    // ------------------------------------------------------------------------
    // 1. G-Pen (Stamp, analytical, pressure taper, sharp_corners = true)
    // ------------------------------------------------------------------------
    {
        let mut pipeline = NativeStrokePipeline::new();
        let pipe_cfg = StrokePipelineConfig {
            base_size: 26.0,
            min_size_factor: 0.12,
            use_pressure: true,
            stabilization: 0.0,
            sharp_corners: true,
            smoothing: true,
            ..Default::default()
        };
        let raw_pts = make_diagonal_seam_points(48, 26.0, true);
        let mut pts = Vec::new();
        let first = raw_pts[0];
        let s0 = pipeline.begin(
            first.x,
            first.y,
            first.pressure,
            0.0,
            0.0,
            0.0,
            first.timestamp_ms,
            false,
            None,
            pipe_cfg,
        );
        if let Some(p) = s0.initial_point {
            pts.push(p);
        }
        for p in raw_pts.iter().skip(1) {
            let _ = pipeline.push_move(
                p.x,
                p.y,
                p.pressure,
                0.0,
                0.0,
                0.0,
                p.timestamp_ms,
                false,
            );
        }
        let end = pipeline.end(raw_pts.last().unwrap().timestamp_ms + 8.0);
        let finalized = end
            .finalized_points
            .unwrap_or_else(|| pipeline.committed_points().to_vec());
        assert!(finalized.len() >= 10, "[G-Pen] pipeline produced too few points");

        let g_pen = NativeBrushConfig {
            fg_color: [0.08, 0.08, 0.12],
            size: 26.0,
            min_size_factor: 0.12,
            opacity: 1.0,
            hardness: 0.96,
            spacing: 0.08,
            sharp_corners: true,
            use_pressure: true,
            ..Default::default()
        };
        verify_stamp_or_ribbon_parity(
            &mut renderer,
            "1-g-pen",
            g_pen,
            &finalized,
            None,
            false,
            None,
            diag_windows,
        );
    }

    // ------------------------------------------------------------------------
    // 2. Real G-Pen (Stamp, textured tip + random rotation)
    // ------------------------------------------------------------------------
    {
        let pts = make_diagonal_seam_points(40, 28.0, true);
        let real_g_pen = NativeBrushConfig {
            fg_color: [0.10, 0.09, 0.14],
            size: 28.0,
            min_size_factor: 0.15,
            opacity: 1.0,
            hardness: 0.9,
            spacing: 0.10,
            tip_key: Some("tip:real-g-pen".to_string()),
            custom_tip_angle_dynamics: CspAngleDynamicsMode::Random,
            custom_tip_rotation_random_scale: 1.0,
            ..Default::default()
        };
        verify_stamp_or_ribbon_parity(
            &mut renderer,
            "2-real-g-pen",
            real_g_pen,
            &pts,
            None,
            false,
            None,
            diag_windows,
        );
    }

    // ------------------------------------------------------------------------
    // 3. Textured Pen (CspBrushCombineMode::CompareDensity)
    // ------------------------------------------------------------------------
    {
        let pts = make_diagonal_seam_points(40, 28.0, false);
        let textured_pen = NativeBrushConfig {
            fg_color: [0.18, 0.15, 0.22],
            size: 28.0,
            opacity: 0.78,
            brush_density: 0.85,
            hardness: 0.85,
            spacing: 0.10,
            tip_key: Some("tip:pencil-hb-2b".to_string()),
            brush_combine_mode: CspBrushCombineMode::CompareDensity,
            ..Default::default()
        };
        verify_stamp_or_ribbon_parity(
            &mut renderer,
            "3-textured-pen-compare-density",
            textured_pen,
            &pts,
            None,
            false,
            None,
            diag_windows,
        );
    }

    // ------------------------------------------------------------------------
    // 4. Darken tip-blend (CspBlendTipsMode::Darken)
    // ------------------------------------------------------------------------
    {
        let pts = make_diagonal_seam_points(40, 30.0, false);
        let darken_tip = NativeBrushConfig {
            fg_color: [0.12, 0.22, 0.42],
            size: 30.0,
            opacity: 0.85,
            brush_density: 0.8,
            hardness: 0.8,
            spacing: 0.12,
            tip_key: Some("tip:pencil-6b-8b".to_string()),
            blend_tips_mode: CspBlendTipsMode::Darken,
            ..Default::default()
        };
        verify_stamp_or_ribbon_parity(
            &mut renderer,
            "4-darken-tip-blend",
            darken_tip,
            &pts,
            None,
            false,
            None,
            diag_windows,
        );
    }

    // ------------------------------------------------------------------------
    // 5. Rough Pen (Ribbon continuous mesh)
    // ------------------------------------------------------------------------
    {
        // Upload a deterministic 64x128 organic ribbon tip texture
        let rw = 64u32;
        let rh = 128u32;
        let mut tip_rgba = vec![0u8; (rw * rh * 4) as usize];
        for y in 0..rh {
            for x in 0..rw {
                let nx = (x as f32 + 0.5) / rw as f32 * 2.0 - 1.0;
                let edge = (1.0 - nx.abs()).clamp(0.0, 1.0);
                let grain = 0.72 + 0.28 * (((x * 13 + y * 7) % 17) as f32 / 16.0);
                let a = ((edge * 1.4).clamp(0.0, 1.0) * grain * 255.0).round() as u8;
                let off = ((y * rw + x) * 4) as usize;
                tip_rgba[off] = 255;
                tip_rgba[off + 1] = 255;
                tip_rgba[off + 2] = 255;
                tip_rgba[off + 3] = a;
            }
        }
        renderer
            .upload_brush_texture(
                "parity-rough-ribbon-tip".to_string(),
                BrushTextureKind::Tip,
                false,
                rw,
                rh,
                tip_rgba,
            )
            .expect("upload ribbon tip");

        let pts = make_diagonal_seam_points(44, 28.0, true);
        let rough_pen = NativeBrushConfig {
            fg_color: [0.12, 0.10, 0.10],
            size: 28.0,
            opacity: 0.95,
            hardness: 0.9,
            is_ribbon: true,
            ribbon_repeat_mode: RibbonRepeatMode::Repeat,
            tip_key: Some("parity-rough-ribbon-tip".to_string()),
            ..Default::default()
        };
        verify_stamp_or_ribbon_parity(
            &mut renderer,
            "5-rough-pen-ribbon",
            rough_pen,
            &pts,
            None,
            false,
            None,
            diag_windows,
        );
    }

    // ------------------------------------------------------------------------
    // 6. Watercolor (wet_edge > 0 + paper_texture across tile boundary)
    // ------------------------------------------------------------------------
    {
        let pts = make_diagonal_seam_points(40, 36.0, false);
        let watercolor = NativeBrushConfig {
            fg_color: [0.16, 0.44, 0.76],
            size: 36.0,
            opacity: 0.80,
            brush_density: 0.75,
            hardness: 0.65,
            spacing: 0.10,
            tip_key: Some("pro:watercolor-wash".to_string()),
            surface_texture_id: Some("cold-press-watercolor".to_string()),
            grain: 0.40,
            texture_density: 0.55,
            paper_texture_mode: CspPaperTextureMode::Subtract,
            paper_texture_apply_each_plot: false,
            wet_edge: 0.85,
            wet_edge_radius: 4.0,
            wet_edge_alpha_power: 1.0,
            wet_edge_value_power: 1.0,
            ..Default::default()
        };
        verify_stamp_or_ribbon_parity(
            &mut renderer,
            "6-watercolor-wet-edge-paper",
            watercolor,
            &pts,
            None,
            false,
            None,
            diag_windows,
        );
    }

    // ------------------------------------------------------------------------
    // 7. Dual Brush (primary + secondary combine)
    // ------------------------------------------------------------------------
    {
        let pts = make_diagonal_seam_points(40, 34.0, false);
        let dual_brush = NativeBrushConfig {
            fg_color: [0.55, 0.14, 0.28],
            size: 34.0,
            opacity: 0.95,
            hardness: 0.85,
            spacing: 0.10,
            tip_key: Some("tip:charcoal-pencil".to_string()),
            dual_brush: true,
            dual_brush_config: Some(CspDualBrushConfig {
                enabled: true,
                combine_mode: DualBrushCompositeMode::Multiply,
                size: 34.0,
                link_size: true,
                size_ratio: 1.0,
                spacing: 0.14,
                hardness: 0.8,
                density: 0.9,
                tip_key: Some("tip:mineral-grain-dual".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        };
        verify_stamp_or_ribbon_parity(
            &mut renderer,
            "7-dual-brush",
            dual_brush,
            &pts,
            None,
            false,
            None,
            diag_windows,
        );
    }

    // ------------------------------------------------------------------------
    // 8. ColorMixingStamp (color_mixing = true)
    // ------------------------------------------------------------------------
    {
        let mut doc = make_parity_doc("parity-8-color-mixing");
        let doc_id = doc.id.clone();
        let layer_id = doc.active_layer_id.clone().unwrap();
        // Pre-fill a warm yellow ground band crossing x=256 so pigment pickup & mixing engage
        let base_rect = RectI32::new(96, 96, 320, 320);
        let mut base_px = vec![0u8; (base_rect.width * base_rect.height * 4) as usize];
        for px in base_px.chunks_exact_mut(4) {
            px.copy_from_slice(&[240, 200, 50, 255]);
        }
        let _ = doc
            .layer_mut(&layer_id)
            .unwrap()
            .grid
            .write_rgba8_rect(&base_px, base_rect, 128, None);
        renderer.sync_document(&mut doc, None).expect("sync cmix base");
        let before_bytes = read_full_layer_rgba8(&doc, &layer_id);

        let before_tiles: HashMap<TileCoord, Option<Arc<TileData>>> = {
            let layer = doc.layer(&layer_id).unwrap();
            (0..2)
                .flat_map(|ty| (0..2).map(move |tx| TileCoord::new(tx, ty)))
                .map(|c| (c, layer.grid.tiles.get(&c).cloned()))
                .collect()
        };

        let cmix_brush = NativeBrushConfig {
            fg_color: [0.10, 0.35, 0.88],
            size: 32.0,
            opacity: 0.95,
            hardness: 0.8,
            spacing: 0.10,
            color_mixing: true,
            perceptual_mixing: true,
            amount_of_paint: 0.72,
            density_of_paint: 0.85,
            color_stretch: 0.65,
            ..Default::default()
        };
        assert!(cmix_brush.is_color_mixing_stamp_brush());

        let pts = make_diagonal_seam_points(40, 32.0, false);
        let (tc, ta) = renderer.resolve_brush_tip_metrics(&cmix_brush);
        let mut emitter = StrokeDabEmitter::new(cmix_brush.clone(), 0x8899_AABB, tc, ta);
        let segs = polyline_to_bezier_segments(&pts, 0.0);
        let mut dabs = Vec::with_capacity(256);
        emitter.emit_initial_point(&pts[0], None, 0.0, &mut dabs);
        for seg in &segs {
            emitter.emit_segment(seg, None, 0.0, &mut dabs);
        }

        renderer.begin_natural_paint_stroke(&doc_id, &layer_id, DOC_W, DOC_H, cmix_brush);
        let layer_clone = doc.layer(&layer_id).cloned().unwrap();
        let _ = renderer.dispatch_color_mixing_dabs(&doc, &layer_clone, &dabs, None);
        let batch = renderer
            .commit_natural_paint_to_layer()
            .expect("commit ColorMixingStamp");

        let deltas = {
            let layer = doc.layer_mut(&layer_id).unwrap();
            let (deltas, cleared) = layer.grid.apply_gpu_committed_tiles(
                &layer_id,
                batch.color_tiles,
                &before_tiles,
                128,
            );
            renderer.regenerate_layer_mipmaps(&doc_id, &layer_id, &mut layer.grid, &cleared, None);
            assert_no_nan_or_inf_in_grid(&layer.grid, "8-color-mixing-stamp");
            deltas
        };
        assert!(!deltas.is_empty());
        doc.record_stroke_deltas(&layer_id, "brush", "ColorMixingStamp", deltas, None, None);

        let after_bytes = read_full_layer_rgba8(&doc, &layer_id);
        assert_tile_boundary_continuity_rgba(
            "8-color-mixing-stamp",
            &before_bytes,
            &after_bytes,
            diag_windows,
        );

        doc.undo();
        renderer.sync_document(&mut doc, None).unwrap();
        assert_eq!(
            read_full_layer_rgba8(&doc, &layer_id),
            before_bytes,
            "[8-color-mixing-stamp] Undo must restore base byte-for-byte"
        );
        doc.redo();
        renderer.sync_document(&mut doc, None).unwrap();
        assert_eq!(
            read_full_layer_rgba8(&doc, &layer_id),
            after_bytes,
            "[8-color-mixing-stamp] Redo must restore stroke byte-for-byte"
        );
        renderer.tile_pool_mut().invalidate_document(&doc_id);
    }

    // ------------------------------------------------------------------------
    // 9. NaturalPaint (BristleRibbon + Impasto 3D relief lighting)
    // ------------------------------------------------------------------------
    {
        let mut doc = make_parity_doc("parity-9-natural-paint-impasto");
        let doc_id = doc.id.clone();
        let layer_id = doc.active_layer_id.clone().unwrap();
        renderer.sync_document(&mut doc, None).unwrap();
        let before_bytes = read_full_layer_rgba8(&doc, &layer_id);
        let before_impasto = read_full_impasto_f32(&doc, &layer_id);

        let before_tiles: HashMap<TileCoord, Option<Arc<TileData>>> = (0..2)
            .flat_map(|ty| (0..2).map(move |tx| TileCoord::new(tx, ty)))
            .map(|c| (c, None))
            .collect();

        let np_brush = NativeBrushConfig {
            fg_color: [0.82, 0.22, 0.16],
            size: 36.0,
            min_size_factor: 0.4,
            opacity: 1.0,
            flow: 0.95,
            brush_density: 0.95,
            hardness: 0.85,
            spacing: 0.08,
            preset_key: Some("parity-impasto-oil".to_string()),
            render_mode: BrushRenderMode::BristleRibbon,
            color_mixing: true,
            perceptual_mixing: true,
            amount_of_paint: 0.82,
            density_of_paint: 0.92,
            color_stretch: 0.55,
            mixing_mode: NaturalMixingMode::ImpastoMix,
            surface_texture_id: Some("canvas-linen".to_string()),
            grain: 0.2,
            bristle: Some(BristleSettings {
                profile: BristleProfilePreset::Filbert,
                count: 24,
                clumping: 0.3,
                stiffness: 0.65,
                length: 1.0,
                splay: 0.35,
                irregularity: 0.25,
                edge_ridge: 0.5,
            }),
            natural_paint: Some(NaturalPaintSettings {
                enabled: true,
                spatial_mixing: true,
                pigment_mixing_strength: 0.85,
                paint_load: 0.92,
                depletion_rate: 0.12,
                wetness: 0.4,
                viscosity: 0.7,
                auto_clean: true,
                charge_per_pressure: 0.6,
                dry_brush: 0.0,
                granulation: 0.0,
                penetration_curve: 1.0,
                ..Default::default()
            }),
            impasto: Some(ImpastoSettings {
                enabled: true,
                depth: 0.95,
                bristle_relief: 0.85,
                gloss: 0.55,
                relief_contrast: 1.4,
                light_azimuth: 315.0,
                light_elevation: 45.0,
            }),
            ..Default::default()
        };
        assert!(np_brush.is_natural_paint_brush());

        let pts = make_diagonal_seam_points(48, 36.0, false);
        let mut sim = BristleRibbonSimulator::new(&np_brush, 0xCAFE_BABE);
        let mut caps = Vec::with_capacity(1024);
        sim.step_points(&pts, &np_brush, &mut caps);
        assert!(!caps.is_empty());

        renderer.begin_natural_paint_stroke(&doc_id, &layer_id, DOC_W, DOC_H, np_brush.clone());
        let layer_clone = doc.layer(&layer_id).cloned().unwrap();
        let _ = renderer.dispatch_natural_paint_capsules(&doc, &layer_clone, &caps, None);
        let batch = renderer
            .commit_natural_paint_to_layer()
            .expect("commit NaturalPaint");
        assert!(
            !batch.impasto_tiles.is_empty(),
            "[9-natural-paint] Impasto R16Float height tiles must be populated"
        );

        let all_deltas = {
            let layer = doc.layer_mut(&layer_id).unwrap();
            let (mut color_deltas, cleared) = layer.grid.apply_gpu_committed_tiles(
                &layer_id,
                batch.color_tiles,
                &before_tiles,
                128,
            );
            let (imp_deltas, _) = layer.grid.apply_gpu_committed_impasto_tiles(
                &layer_id,
                batch.impasto_tiles,
                &before_tiles,
            );
            color_deltas.extend(imp_deltas);
            layer.meta.impasto_light = np_brush.impasto_layer_light();
            renderer.regenerate_layer_mipmaps(&doc_id, &layer_id, &mut layer.grid, &cleared, None);
            assert_no_nan_or_inf_in_grid(&layer.grid, "9-natural-paint-impasto");
            color_deltas
        };
        doc.record_stroke_deltas(&layer_id, "brush", "NaturalPaint", all_deltas, None, None);

        let after_bytes = read_full_layer_rgba8(&doc, &layer_id);
        let after_impasto = read_full_impasto_f32(&doc, &layer_id);
        assert_tile_boundary_continuity_rgba(
            "9-natural-paint-impasto",
            &before_bytes,
            &after_bytes,
            diag_windows,
        );

        // Verify Impasto heightfield exists on BOTH sides of x = 256 and 3D relief lighting reacts to azimuth
        let imp_slice = after_impasto.as_slice();
        let imp_left = (128..256)
            .flat_map(|x| (128..384).map(move |y| imp_slice[y * DOC_W as usize + x]))
            .filter(|&h| h > 0.01)
            .count();
        let imp_right = (256..384)
            .flat_map(|x| (128..384).map(move |y| imp_slice[y * DOC_W as usize + x]))
            .filter(|&h| h > 0.01)
            .count();
        assert!(
            imp_left > 0 && imp_right > 0,
            "[9-natural-paint] Impasto heightfield must cross x=256 (left={imp_left}, right={imp_right})"
        );

        let (_, _, lit_a) = renderer
            .render_document_flattened(&doc, None, &FlattenOptions::default())
            .expect("flatten impasto light A");
        doc.layer_mut(&layer_id).unwrap().meta.impasto_light = Some(ImpastoLayerLight {
            enabled: true,
            depth: 1.0,
            gloss: 0.65,
            relief_contrast: 1.6,
            light_azimuth: 135.0,
            light_elevation: 35.0,
        });
        renderer.invalidate_compositor_cache();
        let (_, _, lit_b) = renderer
            .render_document_flattened(&doc, None, &FlattenOptions::default())
            .expect("flatten impasto light B");
        assert_ne!(
            lit_a, lit_b,
            "[9-natural-paint] Impasto 3D relief lighting must respond to directional light azimuth"
        );

        doc.undo();
        renderer.sync_document(&mut doc, None).unwrap();
        assert_eq!(read_full_layer_rgba8(&doc, &layer_id), before_bytes);
        assert_eq!(read_full_impasto_f32(&doc, &layer_id), before_impasto);

        doc.redo();
        renderer.sync_document(&mut doc, None).unwrap();
        assert_eq!(read_full_layer_rgba8(&doc, &layer_id), after_bytes);
        assert_eq!(read_full_impasto_f32(&doc, &layer_id), after_impasto);
        renderer.tile_pool_mut().invalidate_document(&doc_id);
    }

    // ------------------------------------------------------------------------
    // 10a. Eraser across tile boundary
    // ------------------------------------------------------------------------
    {
        let pts = make_diagonal_seam_points(40, 32.0, false);
        let eraser = NativeBrushConfig {
            size: 32.0,
            opacity: 1.0,
            hardness: 0.95,
            spacing: 0.08,
            is_eraser: true,
            ..Default::default()
        };
        let (_before, after) = verify_stamp_or_ribbon_parity(
            &mut renderer,
            "10a-eraser",
            eraser,
            &pts,
            Some((RectI32::new(64, 64, 384, 384), [40, 120, 210, 255])),
            false,
            None,
            diag_windows,
        );
        // Verify untouched region away from stroke remains fully opaque (no accidental full-tile wipe)
        let corner_off = ((90 * DOC_W + 380) * 4) as usize;
        assert_eq!(
            &after[corner_off..corner_off + 4],
            &[40, 120, 210, 255],
            "[10a-eraser] Untouched tile corner must remain intact"
        );
    }

    // ------------------------------------------------------------------------
    // 10b. AlphaLock across tile boundary
    // ------------------------------------------------------------------------
    {
        let pts = make_diagonal_seam_points(40, 32.0, false);
        let brush = NativeBrushConfig {
            fg_color: [0.95, 0.15, 0.15],
            size: 32.0,
            opacity: 1.0,
            hardness: 0.95,
            spacing: 0.08,
            ..Default::default()
        };
        // Band y=200..312, x=96..416 crosses x=256 while y=128..190 and y=320..384 are transparent
        let (_before, after) = verify_stamp_or_ribbon_parity(
            &mut renderer,
            "10b-alpha-lock",
            brush,
            &pts,
            Some((RectI32::new(96, 200, 320, 112), [30, 180, 70, 255])),
            true,
            None,
            &[(224, 224), (256, 256), (288, 288)],
        );
        // Transparent pixels outside the alpha-locked band MUST remain strictly alpha == 0
        for &(tx, ty) in &[(140u32, 140u32), (160, 160), (352, 352), (370, 370)] {
            let off = ((ty * DOC_W + tx) * 4) as usize;
            assert_eq!(
                after[off + 3],
                0,
                "[10b-alpha-lock] Transparent pixel ({tx},{ty}) leaked ink outside alpha lock!"
            );
        }
    }

    // ------------------------------------------------------------------------
    // 10c. LayerMask painting across tile boundary
    // ------------------------------------------------------------------------
    {
        let mut doc = make_parity_doc("parity-10c-layer-mask");
        let doc_id = doc.id.clone();
        let layer_id = doc.active_layer_id.clone().unwrap();
        {
            let layer = doc.layer_mut(&layer_id).unwrap();
            layer.grid.fill_solid_layer(DOC_W, DOC_H, [60, 90, 220, 255]);
            layer.grid.init_mask(255);
        }
        renderer.sync_document(&mut doc, None).unwrap();
        let before_mask = read_full_mask_u8(&doc, &layer_id);

        let before_mask_tiles: HashMap<TileCoord, Option<Arc<TileData>>> = (0..2)
            .flat_map(|ty| (0..2).map(move |tx| TileCoord::new(tx, ty)))
            .map(|c| (c, None))
            .collect();

        // Paint black (lum = 0) onto the reveal-all mask across (128,128) -> (384,384)
        let mask_brush = NativeBrushConfig {
            fg_color: [0.0, 0.0, 0.0],
            size: 32.0,
            opacity: 1.0,
            hardness: 0.95,
            spacing: 0.08,
            ..Default::default()
        };
        let pts = make_diagonal_seam_points(40, 32.0, false);
        let (tc, ta) = renderer.resolve_brush_tip_metrics(&mask_brush);
        let mut emitter = StrokeDabEmitter::new(mask_brush.clone(), 0x10C0_10C0, tc, ta);
        let segs = polyline_to_bezier_segments(&pts, 0.0);
        let mut dabs = Vec::with_capacity(256);
        emitter.emit_initial_point(&pts[0], None, 0.0, &mut dabs);
        for seg in &segs {
            emitter.emit_segment(seg, None, 0.0, &mut dabs);
        }
        renderer.begin_gpu_stroke(DOC_W, DOC_H, false, mask_brush, [0.0, 0.0]);
        let _ = renderer.stamp_gpu_stroke_dabs(&dabs, &[]);

        let mut mask_base = SparseLayerGrid::new(TileFormat::Color32Bit);
        for &c in before_mask_tiles.keys() {
            mask_base.set_tile(
                c,
                Arc::new(TileData::new_solid(
                    TileFormat::Color32Bit,
                    TileKind::Raster,
                    [255, 255, 255, 255],
                )),
            );
        }
        let mask_tmp_id = format!("{layer_id}__mask_tmp");
        let batch = renderer
            .commit_gpu_stroke_to_layer(&doc_id, &mask_tmp_id, &mask_base, None, false, false)
            .expect("commit mask stroke");
        let mask_deltas = {
            let layer = doc.layer_mut(&layer_id).unwrap();
            let (deltas, _) = layer.grid.apply_gpu_committed_mask_tiles(
                &layer_id,
                batch.tiles,
                &before_mask_tiles,
            );
            layer.meta.mask_version = Some(layer.grid.mask_version);
            deltas
        };
        renderer.clear_live_stroke();
        assert!(!mask_deltas.is_empty());
        doc.record_stroke_deltas(&layer_id, "mask", "Mask Stroke", mask_deltas, None, None);

        let after_mask = read_full_mask_u8(&doc, &layer_id);
        let mask_slice = after_mask.as_slice();
        let mask_left = (128..256)
            .flat_map(|x| (128..384).map(move |y| mask_slice[y * DOC_W as usize + x]))
            .filter(|&m| m < 250)
            .count();
        let mask_right = (256..384)
            .flat_map(|x| (128..384).map(move |y| mask_slice[y * DOC_W as usize + x]))
            .filter(|&m| m < 250)
            .count();
        assert!(
            mask_left > 0 && mask_right > 0,
            "[10c-layer-mask] Mask stroke must cross x=256 (left={mask_left}, right={mask_right})"
        );
        for &(cx, cy) in diag_windows {
            let mut changed = 0usize;
            for y in cy.saturating_sub(32)..(cy + 32).min(DOC_H) {
                for x in cx.saturating_sub(32)..(cx + 32).min(DOC_W) {
                    if after_mask[(y * DOC_W + x) as usize] < 250 {
                        changed += 1;
                    }
                }
            }
            assert!(
                changed > 0,
                "[10c-layer-mask] Empty 64x64 gap at ({cx},{cy}) in layer mask!"
            );
        }

        doc.undo();
        renderer.sync_document(&mut doc, None).unwrap();
        assert_eq!(
            read_full_mask_u8(&doc, &layer_id),
            before_mask,
            "[10c-layer-mask] Undo must restore mask byte-for-byte"
        );
        doc.redo();
        renderer.sync_document(&mut doc, None).unwrap();
        assert_eq!(
            read_full_mask_u8(&doc, &layer_id),
            after_mask,
            "[10c-layer-mask] Redo must restore mask stroke byte-for-byte"
        );
        renderer.tile_pool_mut().invalidate_document(&doc_id);
    }

    // ------------------------------------------------------------------------
    // 10d. Selection clipped stroke across tile boundary
    // ------------------------------------------------------------------------
    {
        let mut sel = SparseSelectionMask::new_empty(DOC_W, DOC_H);
        let rect_mask = vec![255u8; 192 * 192];
        sel.combine_rect(
            RectI32::new(160, 160, 192, 192), // [160..352) x [160..352) straddling x=256
            &rect_mask,
            SelectionCombineMode::Replace,
        );
        let pts = make_diagonal_seam_points(40, 30.0, false);
        let brush = NativeBrushConfig {
            fg_color: [0.20, 0.72, 0.35],
            size: 30.0,
            opacity: 1.0,
            hardness: 0.95,
            spacing: 0.08,
            ..Default::default()
        };
        let (_before, after) = verify_stamp_or_ribbon_parity(
            &mut renderer,
            "10d-selection-clipped",
            brush,
            &pts,
            None,
            false,
            Some(sel),
            &[(192, 192), (256, 256), (320, 320)],
        );
        // Pixels outside [160..352) x [160..352) MUST remain strictly un-inked (alpha == 0)
        for &(tx, ty) in &[(136u32, 136u32), (150, 150), (362, 362), (376, 376)] {
            let off = ((ty * DOC_W + tx) * 4) as usize;
            assert_eq!(
                after[off + 3],
                0,
                "[10d-selection-clipped] Ink leaked outside active selection at ({tx},{ty})!"
            );
        }
    }
}

// ============================================================================
// Area 2 End-to-End Input Handoff & Navigation Interruption Tests (Headless DX12)
// ============================================================================

fn spawn_handoff_engine() -> Option<(EngineHandle, crate::ring::InputProducers, String, String)> {
    let (handle, producers) = match EngineHandle::spawn(
        SurfaceTarget::Headless {
            width: 512,
            height: 512,
        },
        EngineConfig {
            doc_width: 512,
            doc_height: 512,
            ..Default::default()
        },
    ) {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("Skipping headless DX12 handoff test (no DX12 adapter): {err}");
            return None;
        }
    };

    let (doc_id, layer_id) = {
        let docs = handle.documents();
        let mut mgr = docs.write();
        let doc = make_parity_doc("handoff-doc");
        let did = doc.id.clone();
        let lid = doc.active_layer_id.clone().unwrap();
        mgr.insert_and_activate(doc);
        (did, lid)
    };

    handle.send_command(EngineCommand::SetVisible(true));
    handle.send_command(EngineCommand::SetViewport(ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 512,
        height_px: 512,
        dpr: 1.0,
    }));
    handle.send_command(EngineCommand::SetCamera(CameraState {
        pan_x: 256.0,
        pan_y: 256.0,
        zoom: 1.0,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    }));
    handle.send_command(EngineCommand::SetFullBrushConfig(Box::new(
        NativeBrushConfig {
            fg_color: [0.05, 0.05, 0.08],
            size: 16.0,
            hardness: 0.95,
            spacing: 0.12,
            stabilization: 0.0,
            smoothing: false,
            post_correction: 0,
            ..Default::default()
        },
    )));
    handle.send_command(EngineCommand::SyncActiveDocument);
    handle.barrier_flush_active_stroke(false);
    // Drain initial startup events
    for _ in handle.events().try_iter() {}

    Some((handle, producers, doc_id, layer_id))
}

fn wait_for_stroke_active(handle: &EngineHandle, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if handle.is_stroke_active() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    handle.is_stroke_active()
}

fn wait_for_stroke_committed_count(
    handle: &EngineHandle,
    expected: usize,
    timeout: Duration,
) -> (usize, usize, usize) {
    let mut strokes = 0usize;
    let mut histories = 0usize;
    let mut thumbs = 0usize;
    let deadline = Instant::now() + timeout;
    let mut settled_until: Option<Instant> = None;
    while Instant::now() < deadline {
        for ev in handle.events().try_iter() {
            match ev {
                EngineEvent::StrokeCommitted { .. } => strokes += 1,
                EngineEvent::HistoryChanged { .. } => histories += 1,
                EngineEvent::ThumbnailsUpdated { .. } => thumbs += 1,
                _ => {}
            }
        }
        if strokes >= expected {
            // Brief settle window so any spurious duplicate HistoryChanged / StrokeCommitted
            // emitted right after the commit is still observed, without burning the full timeout.
            let end = *settled_until.get_or_insert_with(|| Instant::now() + Duration::from_millis(60));
            if Instant::now() >= end {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    (strokes, histories, thumbs)
}

#[test]
fn test_wintab_winink_mouse_seamless_handoff_and_stroke_sync() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some((handle, mut producers, doc_id, _layer_id)) = spawn_handoff_engine() else {
        return;
    };

    let t0 = clock::now_ms();

    // 1. WinTab stroke (backend = 1)
    assert_eq!(
        producers.wintab.push_batch(&[
            NativeInputSample {
                phys_x: 120.0,
                phys_y: 120.0,
                pressure: 0.6,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: t0,
                buttons: 1,
                phase: 1,
                backend: 1,
            },
            NativeInputSample {
                phys_x: 200.0,
                phys_y: 120.0,
                pressure: 0.8,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: t0 + 8.0,
                buttons: 1,
                phase: 2,
                backend: 1,
            },
            NativeInputSample {
                phys_x: 200.0,
                phys_y: 120.0,
                pressure: 0.0,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: t0 + 16.0,
                buttons: 0,
                phase: 3,
                backend: 1,
            },
        ]),
        3
    );
    let (s1, h1, _) = wait_for_stroke_committed_count(&handle, 1, Duration::from_secs(10));
    assert_eq!(s1, 1, "WinTab stroke 1 must commit once");
    assert_eq!(
        h1, 0,
        "Duplicate HistoryChanged must NOT emit alongside StrokeCommitted (which already embeds history)"
    );

    // 2. Switch WinTab -> Mouse (instant handoff after WinTab lift!)
    let tm = t0 + 171.0;
    assert!(producers.nav.push(NativeNavEvent::MouseDraw {
        phys_x: 120.0,
        phys_y: 200.0,
        phase: 1,
        shift_held: false,
        alt_held: false,
        timestamp_ms: tm,
    }));
    assert!(producers.nav.push(NativeNavEvent::MouseDraw {
        phys_x: 240.0,
        phys_y: 200.0,
        phase: 2,
        shift_held: false,
        alt_held: false,
        timestamp_ms: tm + 8.0,
    }));
    assert!(producers.nav.push(NativeNavEvent::MouseDraw {
        phys_x: 240.0,
        phys_y: 200.0,
        phase: 3,
        shift_held: false,
        alt_held: false,
        timestamp_ms: tm + 16.0,
    }));
    let (s2, h2, _) = wait_for_stroke_committed_count(&handle, 1, Duration::from_secs(10));
    assert_eq!(s2, 1, "Mouse stroke after WinTab must commit without dropped click");
    assert_eq!(h2, 0);

    // 3. Switch Mouse -> Windows Ink (backend = 2) -> Mouse (immediate 20ms handoff!) -> Windows Ink
    let ti = tm + 40.0;
    assert_eq!(
        producers.winink.push_batch(&[
            NativeInputSample {
                phys_x: 120.0,
                phys_y: 280.0,
                pressure: 0.7,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: ti,
                buttons: 1,
                phase: 1,
                backend: 2,
            },
            NativeInputSample {
                phys_x: 240.0,
                phys_y: 280.0,
                pressure: 0.9,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: ti + 8.0,
                buttons: 1,
                phase: 2,
                backend: 2,
            },
            NativeInputSample {
                phys_x: 240.0,
                phys_y: 280.0,
                pressure: 0.0,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: ti + 16.0,
                buttons: 0,
                phase: 3,
                backend: 2,
            },
        ]),
        3
    );
    let (s3, _, _) = wait_for_stroke_committed_count(&handle, 1, Duration::from_secs(10));
    assert_eq!(s3, 1, "Windows Ink stroke must commit cleanly");

    // Mouse click 20 ms after Windows Ink lift (instant handoff, no 150 ms blind lockout!)
    let tm2 = ti + 36.0;
    assert!(producers.nav.push(NativeNavEvent::MouseDraw {
        phys_x: 120.0,
        phys_y: 340.0,
        phase: 1,
        shift_held: false,
        alt_held: false,
        timestamp_ms: tm2,
    }));
    assert!(producers.nav.push(NativeNavEvent::MouseDraw {
        phys_x: 240.0,
        phys_y: 340.0,
        phase: 2,
        shift_held: false,
        alt_held: false,
        timestamp_ms: tm2 + 8.0,
    }));
    assert!(producers.nav.push(NativeNavEvent::MouseDraw {
        phys_x: 240.0,
        phys_y: 340.0,
        phase: 3,
        shift_held: false,
        alt_held: false,
        timestamp_ms: tm2 + 16.0,
    }));
    let (s4, _, _) = wait_for_stroke_committed_count(&handle, 1, Duration::from_secs(10));
    assert_eq!(s4, 1, "Mouse stroke 20 ms after Windows Ink lift must not be dropped");

    // Verify all 4 strokes recorded distinct CoW history entries and async thumbnails finish
    let history_len = {
        let docs = handle.documents();
        let mgr = docs.read();
        mgr.get_document(&doc_id).unwrap().history.len()
    };
    assert!(
        history_len >= 5,
        "Expected initial entry + 4 committed strokes in CoW history, got {history_len}"
    );
    let thumb_deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < thumb_deadline && handle.perf_snapshot().async_thumbnails_completed == 0 {
        std::thread::sleep(Duration::from_millis(15));
    }
    assert!(
        handle.perf_snapshot().async_thumbnails_completed >= 1,
        "Async thumbnail worker must produce updated layer thumbnails"
    );

    handle.shutdown();
}

#[test]
fn test_navigation_interrupts_active_stroke_cleanly_without_spurious_resume() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some((handle, mut producers, _doc_id, _layer_id)) = spawn_handoff_engine() else {
        return;
    };

    let mut ts = clock::now_ms();
    let gestures: &[(NativeNavGesture, bool)] = &[
        (NativeNavGesture::Pan, false),
        (NativeNavGesture::Rotate, false), // Space+Shift+Drag smooth rotation (NOT 15° snapped)
        (NativeNavGesture::ZoomDrag, false),
    ];

    for (idx, &(gesture, snap)) in gestures.iter().enumerate() {
        let y = 100.0 + idx as f32 * 80.0;
        // Start an active stylus stroke
        assert_eq!(
            producers.wintab.push_batch(&[
                NativeInputSample {
                    phys_x: 120.0,
                    phys_y: y,
                    pressure: 0.7,
                    tilt_x: 0.0,
                    tilt_y: 0.0,
                    twist: 0.0,
                    timestamp_ms: ts,
                    buttons: 1,
                    phase: 1,
                    backend: 1,
                },
                NativeInputSample {
                    phys_x: 200.0,
                    phys_y: y,
                    pressure: 0.8,
                    tilt_x: 0.0,
                    tilt_y: 0.0,
                    twist: 0.0,
                    timestamp_ms: ts + 8.0,
                    buttons: 1,
                    phase: 2,
                    backend: 1,
                },
            ]),
            2
        );
        assert!(
            wait_for_stroke_active(&handle, Duration::from_secs(2)),
            "Stylus stroke must become active before {gesture:?} navigation interrupts it"
        );

        // Interrupt active stroke with navigation gesture
        assert!(producers.nav.push(NativeNavEvent::GestureStart {
            gesture,
            phys_x: 200.0,
            phys_y: y,
            timestamp_ms: ts + 20.0,
        }));
        assert!(producers.nav.push(NativeNavEvent::GestureMove {
            phys_x: 260.0,
            phys_y: y + 40.0,
            snap_15_deg: snap,
            timestamp_ms: ts + 28.0,
        }));
        assert!(producers.nav.push(NativeNavEvent::GestureEnd {
            timestamp_ms: ts + 36.0,
        }));

        let (committed, _, _) = wait_for_stroke_committed_count(&handle, 1, crate::COLD_SHADER_TIMEOUT);
        assert_eq!(
            committed, 1,
            "Active stroke must commit cleanly when {gesture:?} navigation begins"
        );

        // Trailing phase=2 move & phase=3 up AFTER navigation ends must NEVER resume or double-commit!
        assert_eq!(
            producers.wintab.push_batch(&[
                NativeInputSample {
                    phys_x: 320.0,
                    phys_y: y,
                    pressure: 0.8,
                    tilt_x: 0.0,
                    tilt_y: 0.0,
                    twist: 0.0,
                    timestamp_ms: ts + 50.0,
                    buttons: 1,
                    phase: 2,
                    backend: 1,
                },
                NativeInputSample {
                    phys_x: 320.0,
                    phys_y: y,
                    pressure: 0.0,
                    tilt_x: 0.0,
                    tilt_y: 0.0,
                    twist: 0.0,
                    timestamp_ms: ts + 58.0,
                    buttons: 0,
                    phase: 3,
                    backend: 1,
                },
            ]),
            2
        );
        std::thread::sleep(Duration::from_millis(60));
        let spurious = handle
            .events()
            .try_iter()
            .filter(|e| matches!(e, EngineEvent::StrokeCommitted { .. }))
            .count();
        assert_eq!(
            spurious, 0,
            "Stroke must NEVER resume spuriously after {gesture:?} ends"
        );
        ts += 200.0;
    }

    // Mouse Wheel zoom mid-stroke must ALSO commit the active stroke cleanly!
    assert_eq!(
        producers.winink.push_batch(&[
            NativeInputSample {
                phys_x: 150.0,
                phys_y: 350.0,
                pressure: 0.75,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: ts,
                buttons: 1,
                phase: 1,
                backend: 2,
            },
            NativeInputSample {
                phys_x: 240.0,
                phys_y: 350.0,
                pressure: 0.85,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: ts + 8.0,
                buttons: 1,
                phase: 2,
                backend: 2,
            },
        ]),
        2
    );
    assert!(
        wait_for_stroke_active(&handle, Duration::from_secs(2)),
        "Stylus stroke must become active before Mouse Wheel zoom interrupts it"
    );

    assert!(producers.nav.push(NativeNavEvent::Wheel {
        phys_x: 240.0,
        phys_y: 350.0,
        delta_x: 0.0,
        delta_y: -100.0,
        ctrl_held: false,
        shift_held: false,
        timestamp_ms: ts + 20.0,
    }));
    let (wheel_committed, _, _) =
        wait_for_stroke_committed_count(&handle, 1, crate::COLD_SHADER_TIMEOUT);
    assert_eq!(
        wheel_committed, 1,
        "Mouse Wheel zoom mid-stroke must commit the active stroke cleanly"
    );

    // Stylus phase=1 while Space bit (0x0400) is held must NEVER paint a stray dot!
    assert_eq!(
        producers.wintab.push_batch(&[
            NativeInputSample {
                phys_x: 256.0,
                phys_y: 256.0,
                pressure: 0.9,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: ts + 100.0,
                buttons: 1 | 0x0400, // Space held
                phase: 1,
                backend: 1,
            },
            NativeInputSample {
                phys_x: 280.0,
                phys_y: 256.0,
                pressure: 0.0,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                timestamp_ms: ts + 116.0,
                buttons: 0x0400,
                phase: 3,
                backend: 1,
            },
        ]),
        2
    );
    std::thread::sleep(Duration::from_millis(60));
    let stray = handle
        .events()
        .try_iter()
        .filter(|e| matches!(e, EngineEvent::StrokeCommitted { .. }))
        .count();
    assert_eq!(stray, 0, "Stylus down while Space is held must never paint a stray stroke");

    // Verify NotifySurfaceInvalidated emits ViewportInvalidated cleanly
    handle.send_command(EngineCommand::NotifySurfaceInvalidated);
    let mut got_invalidated = false;
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline && !got_invalidated {
        for ev in handle.events().try_iter() {
            if matches!(ev, EngineEvent::ViewportInvalidated) {
                got_invalidated = true;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        got_invalidated,
        "NotifySurfaceInvalidated must emit ViewportInvalidated to trigger UI re-measurement"
    );

    handle.shutdown();
}

// ============================================================================
// Wave 1 Headless DX12 GPU Verification Tests (#7.5, #7.6, #7.7, #7.9, #7.14, #7.16, #7.25, #17.5)
// ============================================================================

fn mk_dx12_pt(x: f64, y: f64, pressure: f32, width: f32, timestamp_ms: f64) -> StrokePoint {
    StrokePoint {
        x,
        y,
        pressure,
        width,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        velocity: 0.0,
        timestamp_ms,
        is_corner: false,
    }
}

#[test]
fn test_wave1_dx12_mipmaps_opacity_ceiling_darken_compare_sdf_aa_and_bayer_commit() {
    use crate::brush::CspSensorConfig;

    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(512, 512) else {
        return;
    };

    // 1. Premultiplied mipmap chain generation on uploaded tips & procedural paper (#7.5)
    let mut tip_cache = crate::brush::TipTextureCache::new(renderer.device(), renderer.queue());
    let tip_rgba = vec![255u8; 128 * 128 * 4];
    tip_cache
        .upload_rgba8(
            renderer.device(),
            renderer.queue(),
            "wave1-mip-tip".to_string(),
            BrushTextureKind::Tip,
            128,
            128,
            tip_rgba,
        )
        .expect("upload mip tip");
    let (has_tip, tip_arr) = tip_cache.resolve_tip_set(
        renderer.device(),
        renderer.queue(),
        Some("wave1-mip-tip"),
        &[],
    );
    assert!(has_tip);
    let tip_mip_levels = tip_arr.mip_level_count;
    assert!(
        tip_mip_levels >= 7,
        "128x128 tip must generate full mipmap chain (>=7 levels), got {tip_mip_levels}"
    );
    let paper_mip_levels = tip_cache
        .resolve_paper_texture(
            renderer.device(),
            renderer.queue(),
            None,
            Some("cold-press-watercolor"),
        )
        .mip_level_count;
    assert!(
        paper_mip_levels >= 8,
        "Procedural paper texture must generate full mipmap chain, got {paper_mip_levels}"
    );

    // 2. Opacity ceiling vs Flow buildup (#7.6): 30 overlapping dabs with flow=0.25 & opacity_sensor=0.45
    //    must build smoothly yet NEVER exceed ~0.45 * 255 = 115!
    let op_cap_brush = NativeBrushConfig {
        fg_color: [0.9, 0.1, 0.1],
        size: 40.0,
        opacity: 1.0,
        flow: 0.25,
        brush_density: 1.0,
        hardness: 1.0,
        spacing: 0.05,
        use_pressure: true,
        opacity_sensor: Some(CspSensorConfig {
            use_pressure: true,
            pressure_min: 0.45,
            pressure_curve: Some(vec![[0.0, 0.0], [1.0, 0.0]]),
            ..Default::default()
        }),
        ..Default::default()
    };
    let mut doc_cap = make_parity_doc("wave1-op-cap");
    let lid_cap = doc_cap.active_layer_id.clone().unwrap();
    let pts_cap = [
        mk_dx12_pt(100.0, 128.0, 0.8, 40.0, 0.0),
        mk_dx12_pt(160.0, 128.0, 0.8, 40.0, 30.0),
    ];
    let segs_cap = polyline_to_bezier_segments(&pts_cap, 0.0);
    let mut em_cap = StrokeDabEmitter::new(op_cap_brush.clone(), 11, 1, 1.0);
    let mut dabs_cap = Vec::new();
    em_cap.emit_initial_point(&pts_cap[0], None, 0.0, &mut dabs_cap);
    for seg in &segs_cap {
        em_cap.emit_segment(seg, None, 0.0, &mut dabs_cap);
    }
    assert!(dabs_cap.len() >= 25);
    renderer.begin_gpu_stroke(DOC_W, DOC_H, false, op_cap_brush, [0.0, 0.0]);
    let _ = renderer.stamp_gpu_stroke_dabs(&dabs_cap, &[]);
    let batch_cap = renderer
        .commit_gpu_stroke_to_layer(&doc_cap.id, &lid_cap, &doc_cap.layer(&lid_cap).unwrap().grid, None, false, false)
        .expect("commit op cap");
    let _ = doc_cap
        .layer_mut(&lid_cap)
        .unwrap()
        .grid
        .apply_gpu_committed_tiles(&lid_cap, batch_cap.tiles, &HashMap::new(), 128);
    let px_cap = doc_cap.layer(&lid_cap).unwrap().grid.get_pixel_rgba8(130, 128, None);
    assert!(
        (95..=125).contains(&px_cap[3]),
        "Opacity ceiling=0.45 must cap 30 overlapping flow=0.25 dabs near 115, got alpha={}",
        px_cap[3]
    );

    // 3. Premul-safe Compare (#7.6): overlapping colored semi-transparent dabs preserve pure color & rgb<=a
    let cmp_brush = NativeBrushConfig {
        fg_color: [0.15, 0.55, 0.90],
        size: 40.0,
        opacity: 1.0,
        flow: 0.40,
        hardness: 1.0,
        spacing: 0.08,
        adjust_density_by_gap: false,
        blend_tips_mode: CspBlendTipsMode::Compare,
        ..Default::default()
    };
    let mut doc_cmp = make_parity_doc("wave1-cmp");
    let lid_cmp = doc_cmp.active_layer_id.clone().unwrap();
    let mut em_cmp = StrokeDabEmitter::new(cmp_brush.clone(), 22, 1, 1.0);
    let mut dabs_cmp = Vec::new();
    em_cmp.emit_initial_point(&pts_cap[0], None, 0.0, &mut dabs_cmp);
    for seg in &segs_cap {
        em_cmp.emit_segment(seg, None, 0.0, &mut dabs_cmp);
    }
    renderer.begin_gpu_stroke(DOC_W, DOC_H, false, cmp_brush, [0.0, 0.0]);
    let _ = renderer.stamp_gpu_stroke_dabs(&dabs_cmp, &[]);
    let batch_cmp = renderer
        .commit_gpu_stroke_to_layer(&doc_cmp.id, &lid_cmp, &doc_cmp.layer(&lid_cmp).unwrap().grid, None, false, false)
        .expect("commit compare");
    let _ = doc_cmp
        .layer_mut(&lid_cmp)
        .unwrap()
        .grid
        .apply_gpu_committed_tiles(&lid_cmp, batch_cmp.tiles, &HashMap::new(), 128);
    let px_cmp = doc_cmp.layer(&lid_cmp).unwrap().grid.get_pixel_rgba8(130, 128, None);
    assert!(
        (90..=115).contains(&px_cmp[3]) && px_cmp[2] > px_cmp[1] && px_cmp[1] > px_cmp[0] && px_cmp[0] < 65,
        "Compare mode must stay bounded (~102) with uncorrupted blue color (no white/magenta blowup), got {px_cmp:?}"
    );

    // 4. Frame-rate-independent per-dab Darken (#7.6): 1-batch vs per-dab batches produce identical pixels!
    let darken_brush = NativeBrushConfig {
        fg_color: [0.3, 0.7, 0.2],
        size: 36.0,
        opacity: 1.0,
        flow: 0.35,
        hardness: 0.85,
        spacing: 0.2,
        adjust_density_by_gap: false,
        blend_tips_mode: CspBlendTipsMode::Darken,
        ..Default::default()
    };
    let mut em_dk = StrokeDabEmitter::new(darken_brush.clone(), 33, 1, 1.0);
    let mut dabs_dk = Vec::new();
    em_dk.emit_initial_point(&pts_cap[0], None, 0.0, &mut dabs_dk);
    for seg in &segs_cap {
        em_dk.emit_segment(seg, None, 0.0, &mut dabs_dk);
    }
    let run_darken = |renderer: &mut GpuRenderer, split: bool| -> [u8; 4] {
        let mut d = make_parity_doc(if split { "dk-split" } else { "dk-batch" });
        let lid = d.active_layer_id.clone().unwrap();
        renderer.begin_gpu_stroke(DOC_W, DOC_H, false, darken_brush.clone(), [0.0, 0.0]);
        if split {
            for dab in &dabs_dk {
                let _ = renderer.stamp_gpu_stroke_dabs(std::slice::from_ref(dab), &[]);
            }
        } else {
            let _ = renderer.stamp_gpu_stroke_dabs(&dabs_dk, &[]);
        }
        let b = renderer
            .commit_gpu_stroke_to_layer(&d.id, &lid, &d.layer(&lid).unwrap().grid, None, false, false)
            .expect("commit darken");
        let _ = d
            .layer_mut(&lid)
            .unwrap()
            .grid
            .apply_gpu_committed_tiles(&lid, b.tiles, &HashMap::new(), 128);
        d.layer(&lid).unwrap().grid.get_pixel_rgba8(130, 128, None)
    };
    let px_batch = run_darken(&mut renderer, false);
    let px_split = run_darken(&mut renderer, true);
    assert!(
        px_batch[3] > 120 && px_batch[3].abs_diff(px_split[3]) <= 1,
        "Darken must be frame-rate-independent: batch={px_batch:?} vs per-dab={px_split:?}"
    );

    // 5. Analytical elliptical SDF AA symmetry on 10:1 flat nib (#7.7): major & minor AA widths match!
    let nib_brush = NativeBrushConfig {
        fg_color: [0.0, 0.0, 0.0],
        size: 80.0,
        thickness: 0.1, // 80px wide x 8px tall (10:1 flat calligraphy nib!)
        hardness: 1.0,
        opacity: 1.0,
        flow: 1.0,
        anti_alias: 2,
        ..Default::default()
    };
    let mut doc_nib = make_parity_doc("wave1-nib-aa");
    let lid_nib = doc_nib.active_layer_id.clone().unwrap();
    let mut em_nib = StrokeDabEmitter::new(nib_brush.clone(), 44, 1, 1.0);
    let mut dabs_nib = Vec::new();
    em_nib.emit_initial_point(&mk_dx12_pt(128.0, 128.0, 1.0, 80.0, 0.0), None, 0.0, &mut dabs_nib);
    renderer.begin_gpu_stroke(DOC_W, DOC_H, false, nib_brush, [0.0, 0.0]);
    let _ = renderer.stamp_gpu_stroke_dabs(&dabs_nib, &[]);
    let batch_nib = renderer
        .commit_gpu_stroke_to_layer(&doc_nib.id, &lid_nib, &doc_nib.layer(&lid_nib).unwrap().grid, None, false, false)
        .expect("commit nib");
    let _ = doc_nib
        .layer_mut(&lid_nib)
        .unwrap()
        .grid
        .apply_gpu_committed_tiles(&lid_nib, batch_nib.tiles, &HashMap::new(), 128);
    let grid_nib = &doc_nib.layer(&lid_nib).unwrap().grid;
    let major_aa_px = (128..180)
        .filter(|&x| {
            let a = grid_nib.get_pixel_rgba8(x, 128, None)[3];
            a > 5 && a < 250
        })
        .count();
    let minor_aa_px = (128..145)
        .filter(|&y| {
            let a = grid_nib.get_pixel_rgba8(128, y, None)[3];
            a > 5 && a < 250
        })
        .count();
    assert!(
        major_aa_px <= 3 && minor_aa_px <= 3,
        "10:1 flat nib must have crisp ~1-2px AA on BOTH major and minor axes (not 10x isotropic blur!): major={major_aa_px}, minor={minor_aa_px}"
    );

    // 6. CompareDensity commit mode (#17.5): stroke_a=0.5 over dst_a=0.2 must blend smoothly (~128), NOT jump to 255!
    let mut doc_cd = make_parity_doc("wave1-cmp-density");
    let lid_cd = doc_cd.active_layer_id.clone().unwrap();
    {
        let mut raw = vec![0u8; 256 * 256 * 4];
        for px in raw.as_chunks_mut::<4>().0 {
            *px = [20, 40, 220, 51]; // dst_a = 0.20 (blue)
        }
        doc_cd.layer_mut(&lid_cd).unwrap().grid.set_tile(
            TileCoord::new(0, 0),
            Arc::new(TileData::from_raw_auto_compact(
                TileFormat::Color32Bit,
                TileKind::Raster,
                raw,
            )),
        );
    }
    let cd_brush = NativeBrushConfig {
        fg_color: [0.95, 0.15, 0.10],
        size: 40.0,
        opacity: 0.5,
        flow: 1.0,
        hardness: 1.0,
        brush_combine_mode: CspBrushCombineMode::CompareDensity,
        ..Default::default()
    };
    let mut em_cd = StrokeDabEmitter::new(cd_brush.clone(), 55, 1, 1.0);
    let mut dabs_cd = Vec::new();
    em_cd.emit_initial_point(&mk_dx12_pt(128.0, 128.0, 1.0, 40.0, 0.0), None, 0.0, &mut dabs_cd);
    renderer.begin_gpu_stroke(DOC_W, DOC_H, false, cd_brush, [0.0, 0.0]);
    let _ = renderer.stamp_gpu_stroke_dabs(&dabs_cd, &[]);
    let batch_cd = renderer
        .commit_gpu_stroke_to_layer(&doc_cd.id, &lid_cd, &doc_cd.layer(&lid_cd).unwrap().grid, None, false, false)
        .expect("commit compare density");
    let _ = doc_cd
        .layer_mut(&lid_cd)
        .unwrap()
        .grid
        .apply_gpu_committed_tiles(&lid_cd, batch_cd.tiles, &HashMap::new(), 128);
    let px_cd = doc_cd.layer(&lid_cd).unwrap().grid.get_pixel_rgba8(128, 128, None);
    assert!(
        (115..=145).contains(&px_cd[3]) && px_cd[0] > 140 && px_cd[2] > 15,
        "CompareDensity commit (stroke=0.5 red over dst=0.2 blue) must yield alpha~128 and smooth blend (not hard overwrite!), got {px_cd:?}"
    );
}

#[test]
fn test_wave1_dx12_ribbon_single_opacity_and_zero_white_halo() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(512, 512) else {
        return;
    };

    // Semi-transparent pure-red color tip (straight RGBA = [200, 40, 40, 128]):
    // Old ribbon divided straight RGB by tex.a -> bogus white halo ([255, 80, 80]), AND applied opacity^2!
    let mut tip = Vec::with_capacity(64 * 64 * 4);
    for _ in 0..(64 * 64) {
        tip.extend_from_slice(&[200, 40, 40, 128]);
    }
    renderer
        .upload_brush_texture(
            "wave1-ribbon-semi-red".to_string(),
            BrushTextureKind::Tip,
            false,
            64,
            64,
            tip,
        )
        .expect("upload ribbon tip");

    let brush = NativeBrushConfig {
        fg_color: [1.0, 1.0, 1.0],
        size: 40.0,
        opacity: 0.5,
        flow: 1.0,
        brush_density: 1.0,
        use_pressure: false,
        is_ribbon: true,
        is_color_tip: true,
        tip_key: Some("wave1-ribbon-semi-red".to_string()),
        ..Default::default()
    };
    let mut doc = make_parity_doc("wave1-ribbon");
    let lid = doc.active_layer_id.clone().unwrap();
    let pts: Vec<StrokePoint> = (0..=16)
        .map(|i| mk_dx12_pt(60.0 + i as f64 * 12.0, 128.0, 1.0, 40.0, i as f64 * 5.0))
        .collect();

    let (tw, th, sc) = renderer.resolve_ribbon_tip_dims(&brush);
    let mut rb = RibbonMeshBuilder::new(tw, th, sc, 999);
    let mut verts = Vec::new();
    let _ = rb.push_points(&pts, &brush, &mut verts);
    let _ = rb.finish(&brush, &mut verts);
    renderer.begin_gpu_stroke(DOC_W, DOC_H, false, brush, [0.0, 0.0]);
    let _ = renderer.stamp_gpu_ribbon_vertices(&verts, &[], false);
    let batch = renderer
        .commit_gpu_stroke_to_layer(&doc.id, &lid, &doc.layer(&lid).unwrap().grid, None, false, false)
        .expect("commit ribbon");
    let _ = doc
        .layer_mut(&lid)
        .unwrap()
        .grid
        .apply_gpu_committed_tiles(&lid, batch.tiles, &HashMap::new(), 128);

    let px = doc.layer(&lid).unwrap().grid.get_pixel_rgba8(156, 128, None);
    // Expected alpha = tip_a(0.5) * config.opacity(0.5) = 0.25 (~64), NOT opacity^2 = 0.125 (~32)!
    // Expected RGB = [200, 40, 40], ZERO white halo ([255, 80, 80])!
    assert!(
        (52..=78).contains(&px[3]),
        "Ribbon must apply config.opacity ONCE (alpha~64, not opacity^2~32): got {px:?}"
    );
    assert!(
        px[0] <= 218 && px[0] >= 180 && px[1] <= 55 && px[2] <= 55,
        "Ribbon color tip must have ZERO white halo from double-unpremultiply: got {px:?}"
    );
}

#[test]
fn test_wave1_dx12_oklab_wet_edge_yellow_large_radius_and_cmix_reraster_use_blur() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(512, 512) else {
        return;
    };

    // 1. Bright yellow watercolor stroke with wet_edge_radius = 24 (> old 14px cap):
    //    OKLab chroma-deepening must keep yellow warm golden-amber (r >= g), NEVER muddy olive!
    let wet_yellow = NativeBrushConfig {
        fg_color: [1.0, 0.92, 0.08],
        size: 80.0,
        opacity: 0.75,
        flow: 1.0,
        hardness: 0.95,
        spacing: 0.1,
        wet_edge: 0.80,
        wet_edge_radius: 24.0,
        wet_edge_value_power: 1.4,
        ..Default::default()
    };
    let mut doc_wet = make_parity_doc("wave1-wet-yellow");
    let lid_wet = doc_wet.active_layer_id.clone().unwrap();
    let pts_w = [
        mk_dx12_pt(120.0, 200.0, 1.0, 80.0, 0.0),
        mk_dx12_pt(340.0, 200.0, 1.0, 80.0, 40.0),
    ];
    let segs_w = polyline_to_bezier_segments(&pts_w, 0.0);
    let mut em_w = StrokeDabEmitter::new(wet_yellow.clone(), 123, 1, 1.0);
    let mut dabs_w = Vec::new();
    em_w.emit_initial_point(&pts_w[0], None, 0.0, &mut dabs_w);
    for seg in &segs_w {
        em_w.emit_segment(seg, None, 0.0, &mut dabs_w);
    }
    renderer.begin_gpu_stroke(DOC_W, DOC_H, false, wet_yellow, [0.0, 0.0]);
    let _ = renderer.stamp_gpu_stroke_dabs(&dabs_w, &[]);
    let batch_w = renderer
        .commit_gpu_stroke_to_layer(&doc_wet.id, &lid_wet, &doc_wet.layer(&lid_wet).unwrap().grid, None, false, false)
        .expect("commit wet yellow");
    let _ = doc_wet
        .layer_mut(&lid_wet)
        .unwrap()
        .grid
        .apply_gpu_committed_tiles(&lid_wet, batch_w.tiles, &HashMap::new(), 128);
    let grid_w = &doc_wet.layer(&lid_wet).unwrap().grid;
    let center_px = grid_w.get_pixel_rgba8(230, 200, None);
    let rim_px = grid_w.get_pixel_rgba8(230, 166, None);
    assert!(rim_px[3] > 100 && center_px[3] > 100);
    assert!(
        rim_px[0] >= rim_px[1] && rim_px[0] > rim_px[2] + 100,
        "OKLab wet-edge yellow rim must shift warm golden (r >= g), not muddy olive: rim={rim_px:?}, center={center_px:?}"
    );
    assert!(
        rim_px[1] < center_px[1],
        "Wet-edge rim at r=24 must visibly deepen pigment vs center: rim={rim_px:?}, center={center_px:?}"
    );

    // 2. ColorMixingStamp autoClean=false finalize reraster snapshot (#7.14) + cross-tile premul use_blur (#17.5)
    let cmix_blur_brush = NativeBrushConfig {
        fg_color: [1.0, 0.90, 0.05],
        size: 44.0,
        opacity: 1.0,
        flow: 0.9,
        brush_density: 0.9,
        hardness: 0.85,
        spacing: 0.12,
        preset_key: Some("wave1-cmix-reraster".to_string()),
        color_mixing: true,
        amount_of_paint: 0.65,
        density_of_paint: 0.85,
        color_stretch: 0.6,
        use_blur: true,
        blur_strength: 0.65,
        natural_paint: Some(NaturalPaintSettings {
            enabled: false,
            auto_clean: false,
            ..Default::default()
        }),
        ..Default::default()
    };
    let mut doc_cm = make_parity_doc("wave1-cmix-blur");
    let lid_cm = doc_cm.active_layer_id.clone().unwrap();
    let pts_cm = [
        mk_dx12_pt(200.0, 256.0, 0.85, 44.0, 0.0),
        mk_dx12_pt(312.0, 256.0, 0.85, 44.0, 30.0),
    ];
    let segs_cm = polyline_to_bezier_segments(&pts_cm, 0.0);
    let mut em_cm = StrokeDabEmitter::new(cmix_blur_brush.clone(), 456, 1, 1.0);
    let mut dabs_cm = Vec::new();
    em_cm.emit_initial_point(&pts_cm[0], None, 0.0, &mut dabs_cm);
    for seg in &segs_cm {
        em_cm.emit_segment(seg, None, 0.0, &mut dabs_cm);
    }
    let tel_cm = em_cm.take_telemetry();
    let layer_snap = doc_cm.layer(&lid_cm).cloned().unwrap();

    // Live pass
    renderer.begin_natural_paint_stroke(&doc_cm.id, &lid_cm, DOC_W, DOC_H, cmix_blur_brush.clone());
    renderer
        .brush_engine_mut()
        .natural_paint
        .set_pending_cmix_telemetry(tel_cm.clone());
    let _ = renderer.dispatch_color_mixing_dabs(&doc_cm, &layer_snap, &dabs_cm, None);

    // Finalize re-raster pass with pre-stroke snapshot restore (must not double-dirty!)
    renderer
        .brush_engine_mut()
        .natural_paint
        .prepare_finalize_reraster();
    renderer.begin_natural_paint_stroke(&doc_cm.id, &lid_cm, DOC_W, DOC_H, cmix_blur_brush);
    renderer
        .brush_engine_mut()
        .natural_paint
        .set_pending_cmix_telemetry(tel_cm);
    let _ = renderer.dispatch_color_mixing_dabs(&doc_cm, &layer_snap, &dabs_cm, None);
    let batch_cm = renderer
        .commit_natural_paint_to_layer()
        .expect("commit cmix blur reraster");
    let _ = doc_cm
        .layer_mut(&lid_cm)
        .unwrap()
        .grid
        .apply_gpu_committed_tiles(&lid_cm, batch_cm.color_tiles, &HashMap::new(), 128);

    let grid_cm = &doc_cm.layer(&lid_cm).unwrap().grid;
    // Cross-tile seam continuity at x=255 vs x=256 (with use_blur enabled!)
    let left_seam = grid_cm.get_pixel_rgba8(255, 256, None);
    let right_seam = grid_cm.get_pixel_rgba8(256, 256, None);
    assert!(
        left_seam[3] > 180
            && right_seam[3] > 180
            && left_seam[3].abs_diff(right_seam[3]) <= 8
            && left_seam[0].abs_diff(right_seam[0]) <= 8,
        "Cross-tile use_blur must stay seamless at x=255/256: left={left_seam:?}, right={right_seam:?}"
    );
    // Zero black edge fringing on semi-transparent anti-aliased edge pixels!
    let mut checked_edges = 0usize;
    for y in 230..282 {
        let p = grid_cm.get_pixel_rgba8(256, y, None);
        if p[3] >= 25 && p[3] <= 200 {
            checked_edges += 1;
            assert!(
                p[0] >= 210 && p[1] >= 180,
                "Premultiplied use_blur edge must have ZERO black fringing on yellow stroke! got {p:?} at y={y}"
            );
        }
    }
    assert!(checked_edges >= 4, "Expected semi-transparent edge pixels to inspect, found {checked_edges}");
}
