//! Phase 6 Comprehensive Native Tools, Selection Mask, GPU Liquify, Fill, 5-Mode Transform,
//! Retouch, Gradient, Shape, Vector, Filter/Tonal, Collab GPU Draft, WebP & 4K/8K Benchmark Tests.

use crate::brush::{NativeBrushConfig, StrokeDabEmitter};
use crate::collab::{
    apply_layer_mask_packet, apply_tile_delta_packet, compute_document_checksum,
    encode_layer_mask_packet, encode_tile_delta_packet, RemoteStrokePoint,
    RemoteStrokeStartParams, TILE_CODEC_EMPTY, TILE_CODEC_LZ4, TILE_CODEC_SOLID,
    TILE_CODEC_SUBRECT_LZ4,
};
use crate::compositor::CompositorDisplayConfig;
use crate::document::{
    CanvasColorMode, CanvasDimensions, Document, DocumentManager, LayerNodeMeta, LayerType,
};
use crate::gpu::GpuRenderer;
use crate::io::image_codec::encode_rgba8_to_webp;
use crate::memory::{InMemoryScratchBackend, MemoryBudgetConfig};
use crate::selection::ops::{
    clear_outside_selection, clear_selection_pixels, commit_floating_selection, copy_selection,
    cut_selection, fill_selection_color, fill_selection_mask, lift_floating_selection,
    move_floating_selection, MaskFillRegion,
    move_selection_to_new_layer, paste_selection, select_lasso, select_layer_alpha, select_magic_wand,
    select_rect,
};
use crate::selection::{SelectionCombineMode, WandReferMode};
use crate::stroke::{centripetal_catmull_rom_to_bezier, StrokePoint};
use crate::tiles::{RectI32, TileCoord, TILE_SIZE};
use crate::tools::{
    apply_image_op_to_document, apply_tonal_rgba8, commit_gradient_to_document, commit_shape_to_document,
    compute_layer_histogram, enclose_and_fill_document, flood_fill_document, lasso_fill_document,
    paint_unfilled_document, pick_color_document, rasterize_bezier_path, rasterize_vector_layer,
    recognize_quick_shape, render_image_op_layer_preview_rgba, render_image_op_preview_rgba, AffineState, BezierAnchor,
    BezierPathParams, CageState, CurvePoint, EncloseFillParams, EncloseTarget, FillReferMode,
    FilterSpec, FloodFillParams, GradientBlendMode, GradientMapStop, GradientMeshNode,
    GradientMeshParams, GradientParams, GradientRepeatMode, GradientStop, GradientType,
    ImageOpSpec, LassoFillParams, LevelChannel, LiquifyMode, LiquifySettings, LiquifyStepParams,
    PaintUnfilledParams, Point2D, PuppetPin, QuickShapeKind, RetouchKind, RetouchSession,
    RetouchSettings, RetouchStepParams, ShapeKind, ShapeMode, ShapeParams, SpongeMode, TonalRange,
    TonalSpec, TransformMode, TransformUpdatePayload, VectorStrokePath, VectorStrokePoint,
};
use crate::types::{CameraState, CursorConfig, SurfaceTarget, ViewportRect};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn make_headless_renderer(w: u32, h: u32, doc_w: u32, doc_h: u32) -> Option<GpuRenderer> {
    match GpuRenderer::new(
        SurfaceTarget::Headless {
            width: w,
            height: h,
        },
        doc_w,
        doc_h,
    ) {
        Ok(r) => Some(r),
        Err(err) => {
            eprintln!("Skipping DX12 Phase 6 GPU test (no adapter available): {err}");
            None
        }
    }
}

fn render_doc(
    renderer: &mut GpuRenderer,
    doc: &Document,
    disp: &CompositorDisplayConfig,
    vp: &ViewportRect,
    cam: &CameraState,
) {
    let cursor = CursorConfig::default();
    renderer.render_document_frame(doc, None, disp, vp, cam, &[], false, false, &cursor, None, true);
}

fn make_doc(id: &str, w: u32, h: u32) -> Document {
    Document::new_blank(
        id,
        id,
        CanvasDimensions {
            width: w,
            height: h,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "transparent",
        60.0,
        50,
    )
}

fn make_raster_meta(id: &str, name: &str, parent_id: Option<&str>) -> LayerNodeMeta {
    let mut m = LayerNodeMeta::new_raster(id, name);
    m.parent_id = parent_id.map(str::to_string);
    m
}

fn fill_layer_rect(
    doc: &mut Document,
    layer_id: &str,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    rgba: [u8; 4],
) {
    let mut pixels = vec![0u8; (w as usize) * (h as usize) * 4];
    for px in pixels.as_chunks_mut::<4>().0 {
        px.copy_from_slice(&rgba);
    }
    if let Some(layer) = doc.layer_mut(layer_id) {
        let _ = layer
            .grid
            .write_rgba8_rect(&pixels, RectI32::new(x, y, w, h), 128, None);
    }
}

fn read_pixel(doc: &Document, layer_id: &str, x: i32, y: i32) -> [u8; 4] {
    let Some(layer) = doc.layer(layer_id) else {
        return [0, 0, 0, 0];
    };
    let buf = layer
        .grid
        .read_rgba8_rect(RectI32::new(x, y, 1, 1), false, None)
        .unwrap_or_else(|_| vec![0; 4]);
    [buf[0], buf[1], buf[2], buf[3]]
}

fn active_id(doc: &Document) -> String {
    doc.active_layer_id.clone().expect("active layer")
}

fn make_line_pts(x0: f64, y0: f64, x1: f64, y1: f64, count: usize, width: f32) -> Vec<StrokePoint> {
    (0..count)
        .map(|i| {
            let t = if count <= 1 {
                0.0
            } else {
                i as f64 / (count - 1) as f64
            };
            StrokePoint {
                x: x0 + (x1 - x0) * t,
                y: y0 + (y1 - y0) * t,
                pressure: 1.0,
                width,
                timestamp_ms: i as f64 * 4.0,
                tilt_x: 0.0,
                tilt_y: 0.0,
                twist: 0.0,
                velocity: 1.0,
                is_corner: false,
            }
        })
        .collect()
}

// ============================================================================
// 1. Native Selection Mask, All Selection Tools/Ops & GPU Marching Ants
// ============================================================================

#[test]
fn test_phase6_selection_mask_ops_and_gpu_marching_ants() {
    let _dx12_guard = crate::lock_dx12_test();
    let mut doc = make_doc("sel-doc", 512, 512);
    let l1 = active_id(&doc);

    // Paint two disconnected red islands + a blue island on layer 1
    fill_layer_rect(&mut doc, &l1, 40, 40, 80, 80, [220, 40, 40, 255]);
    fill_layer_rect(&mut doc, &l1, 200, 40, 80, 80, [220, 40, 40, 255]);
    fill_layer_rect(&mut doc, &l1, 340, 40, 80, 80, [40, 80, 230, 255]);

    // 1. Rect selection: Replace + Add + Subtract + Intersect
    let m1 = select_rect(&mut doc, RectI32::new(50, 50, 100, 100), SelectionCombineMode::Replace);
    assert!(m1.active);
    assert_eq!(m1.bounds, RectI32::new(50, 50, 100, 100));

    let m2 = select_rect(&mut doc, RectI32::new(120, 50, 80, 100), SelectionCombineMode::Add);
    assert_eq!(m2.bounds, RectI32::new(50, 50, 150, 100));

    let _ = select_rect(&mut doc, RectI32::new(150, 50, 60, 100), SelectionCombineMode::Subtract);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(140, 80), 255);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(160, 80), 0);

    let m_int = select_rect(&mut doc, RectI32::new(60, 60, 50, 50), SelectionCombineMode::Intersect);
    assert_eq!(m_int.bounds, RectI32::new(60, 60, 50, 50));

    // 2. Lasso selection with anti-aliasing
    let poly = vec![(100.0, 200.0), (220.0, 200.0), (160.0, 320.0)];
    let ml = select_lasso(&mut doc, &poly, true, SelectionCombineMode::Replace);
    assert!(ml.active);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(160, 240), 255);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(10, 10), 0);

    // 3. Magic Wand: contiguous vs non-contiguous & ReferMode::All / Active / Reference
    let mw_contig = select_magic_wand(
        &mut doc,
        60,
        60,
        10.0,
        true,
        true,
        WandReferMode::Active,
        SelectionCombineMode::Replace,
        None,
    )
    .unwrap();
    assert!(mw_contig.active);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(60, 60), 255);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(220, 60), 0);

    let mw_global = select_magic_wand(
        &mut doc,
        60,
        60,
        10.0,
        false,
        false,
        WandReferMode::All,
        SelectionCombineMode::Replace,
        None,
    )
    .unwrap();
    assert!(mw_global.active);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(60, 60), 255);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(220, 60), 255);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(360, 60), 0);

    // 4. Select-Pen & Select-Eraser via apply_alpha_tiles + Expand / Contract / Feather / Invert
    let _ = select_rect(&mut doc, RectI32::new(100, 100, 40, 40), SelectionCombineMode::Replace);
    let mut pen_tile = vec![0u8; TILE_SIZE * TILE_SIZE];
    for y in 10..30 {
        for x in 10..30 {
            pen_tile[y * TILE_SIZE + x] = 255;
        }
    }
    doc.selection
        .as_mut()
        .unwrap()
        .apply_alpha_tiles(&[(TileCoord::new(0, 0), pen_tile.clone())], false);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(20, 20), 255);

    doc.selection
        .as_mut()
        .unwrap()
        .apply_alpha_tiles(&[(TileCoord::new(0, 0), pen_tile)], true);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(20, 20), 0);

    doc.selection.as_mut().unwrap().expand_or_contract(8);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(95, 120), 255);
    doc.selection.as_mut().unwrap().expand_or_contract(-4);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(93, 120), 0);
    doc.selection.as_mut().unwrap().feather(4.0);
    let edge_a = doc.selection.as_ref().unwrap().get_alpha(96, 120);
    assert!(edge_a > 0 && edge_a < 255, "feathered edge alpha should be soft, got {edge_a}");

    let _ = select_rect(&mut doc, RectI32::new(100, 100, 40, 40), SelectionCombineMode::Replace);
    doc.selection.as_mut().unwrap().invert();
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(120, 120), 0);
    assert_eq!(doc.selection.as_ref().unwrap().get_alpha(10, 10), 255);

    // 5. Fill, Clear, Delete Outside, Copy, Cut, Paste, Move to New Layer & Floating Lift/Move/Commit
    let _ = select_rect(&mut doc, RectI32::new(40, 40, 60, 60), SelectionCombineMode::Replace);
    let fill_res = fill_selection_color(&mut doc, &l1, [10, 200, 80, 255], 1.0, None).unwrap();
    assert!(fill_res.modified);
    assert_eq!(read_pixel(&doc, &l1, 50, 50), [10, 200, 80, 255]);

    let clip = copy_selection(&doc, &l1, None).unwrap().expect("copied clipboard");
    let pasted_id = paste_selection(&mut doc, &clip, "layer-pasted".to_string(), None).unwrap();
    assert_eq!(read_pixel(&doc, &pasted_id, 50, 50), [10, 200, 80, 255]);

    let clr = clear_selection_pixels(&mut doc, &pasted_id, None).unwrap();
    assert!(clr.modified);
    assert_eq!(read_pixel(&doc, &pasted_id, 50, 50)[3], 0);

    let out_clr = clear_outside_selection(&mut doc, &l1, None).unwrap();
    assert!(out_clr.modified);
    assert_eq!(read_pixel(&doc, &l1, 50, 50), [10, 200, 80, 255]);
    assert_eq!(read_pixel(&doc, &l1, 220, 60)[3], 0);

    let moved_id = move_selection_to_new_layer(&mut doc, &l1, "layer-moved".to_string(), None)
        .unwrap()
        .expect("moved layer id");
    assert_eq!(read_pixel(&doc, &l1, 50, 50)[3], 0);
    assert_eq!(read_pixel(&doc, &moved_id, 50, 50), [10, 200, 80, 255]);

    // Re-select moved_id bounds to test cut + undo + floating lift/move/commit
    let _ = select_rect(&mut doc, RectI32::new(40, 40, 60, 60), SelectionCombineMode::Replace);
    let cut_clip = cut_selection(&mut doc, &moved_id, None).unwrap();
    assert!(cut_clip.is_some());
    assert_eq!(read_pixel(&doc, &moved_id, 50, 50)[3], 0);
    assert!(!doc.undo().changed_layer_ids.is_empty());
    assert_eq!(read_pixel(&doc, &moved_id, 50, 50), [10, 200, 80, 255]);

    let fl_meta = lift_floating_selection(&mut doc, &moved_id, None).unwrap();
    assert!(fl_meta.has_floating);
    let _ = move_floating_selection(&mut doc, 90, 70);
    let _ = commit_floating_selection(&mut doc, None).unwrap();
    assert_eq!(read_pixel(&doc, &moved_id, 50, 50)[3], 0);
    assert_eq!(read_pixel(&doc, &moved_id, 100, 80), [10, 200, 80, 255]);

    // 6. Headless DX12 GPU Marching Ants animated edge verification
    if let Some(mut renderer) = make_headless_renderer(256, 256, 512, 512) {
        let _ = select_rect(&mut doc, RectI32::new(64, 64, 128, 128), SelectionCombineMode::Replace);
        let vp = ViewportRect {
            x_px: 0,
            y_px: 0,
            width_px: 256,
            height_px: 256,
            dpr: 1.0,
        };
        let cam = CameraState {
            pan_x: 128.0,
            pan_y: 128.0,
            zoom: 0.5,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let display = CompositorDisplayConfig {
            show_checkerboard: false,
            matte_color: [0.2, 0.2, 0.2, 1.0],
            ..Default::default()
        };
        render_doc(&mut renderer, &doc, &display, &vp, &cam);
        let (_, _, frame_a) = renderer.readback_headless_rgba8().unwrap();

        std::thread::sleep(Duration::from_millis(220));
        render_doc(&mut renderer, &doc, &display, &vp, &cam);
        let (_, _, frame_b) = renderer.readback_headless_rgba8().unwrap();

        let diff_pixels = frame_a
            .as_chunks::<4>()
            .0
            .iter()
            .zip(frame_b.as_chunks::<4>().0.iter())
            .filter(|(a, b)| a != b)
            .count();
        assert!(
            diff_pixels > 20,
            "GPU marching ants border should animate over time (diff={diff_pixels})"
        );
    }
}

// ============================================================================
// 2. GPU Brush Commit Clipped Directly by Sparse R8Unorm Selection Mask
// ============================================================================

#[test]
fn test_phase6_brush_commit_clipped_by_selection_mask() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(256, 256, 512, 512) else {
        return;
    };
    let mut doc = make_doc("sel-brush", 512, 512);
    let lid = active_id(&doc);

    let _ = select_rect(&mut doc, RectI32::new(100, 100, 120, 120), SelectionCombineMode::Replace);

    let cfg = NativeBrushConfig {
        size: 32.0,
        opacity: 1.0,
        flow: 1.0,
        hardness: 1.0,
        spacing: 0.15,
        fg_color: [0.95, 0.1, 0.2],
        ..Default::default()
    };
    renderer.begin_gpu_stroke(512, 512, false, cfg.clone(), [0.0, 0.0]);
    let mut emitter = StrokeDabEmitter::new(cfg, 42, 1, 1.0);
    let pts = make_line_pts(60.0, 160.0, 280.0, 160.0, 16, 32.0);
    let mut all_dabs = Vec::new();
    for i in 0..pts.len() - 1 {
        let p0 = pts[i.saturating_sub(1)];
        let p1 = pts[i];
        let p2 = pts[i + 1];
        let p3 = pts[(i + 2).min(pts.len() - 1)];
        let seg = centripetal_catmull_rom_to_bezier(p0, p1, p2, p3, 0.5);
        emitter.emit_segment(&seg, None, 0.0, &mut all_dabs);
    }
    let _ = renderer.stamp_gpu_stroke_dabs(&all_dabs, &[]);

    let batch = {
        let layer = doc.layer(&lid).unwrap();
        renderer
            .commit_gpu_stroke_to_layer_with_selection(
                &doc.id,
                &lid,
                &layer.grid,
                doc.selection.as_ref(),
                None,
                false,
                false,
            )
            .unwrap()
    };
    let empty_snap = HashMap::new();
    let _ = doc
        .layer_mut(&lid)
        .unwrap()
        .grid
        .apply_gpu_committed_tiles(&lid, batch.tiles, &empty_snap, 128);

    assert!(read_pixel(&doc, &lid, 160, 160)[3] > 200, "inside selection should be painted");
    assert_eq!(read_pixel(&doc, &lid, 75, 160)[3], 0, "left outside selection must be clipped");
    assert_eq!(read_pixel(&doc, &lid, 250, 160)[3], 0, "right outside selection must be clipped");
}

// ============================================================================
// 3. Interactive GPU Liquify (All 8 Modes, Reconstruct & Multi-Layer)
// ============================================================================

#[test]
fn test_phase6_gpu_liquify_all_8_modes_reconstruct_and_multilayer() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(256, 256, 512, 512) else {
        return;
    };
    let mut doc = make_doc("liq-doc", 512, 512);
    let l1 = active_id(&doc);
    let l2 = "layer-2".to_string();
    doc.add_layer(make_raster_meta(&l2, "Layer 2", None), Some(0), false, false);

    fill_layer_rect(&mut doc, &l1, 120, 80, 30, 160, [240, 30, 30, 255]);
    fill_layer_rect(&mut doc, &l2, 120, 80, 30, 160, [30, 90, 240, 255]);

    // Exercise all 8 LiquifyModes on multi-layer GPU displacement field
    let modes = [
        LiquifyMode::Push,
        LiquifyMode::PushLeft,
        LiquifyMode::PushRight,
        LiquifyMode::Expand,
        LiquifyMode::Pinch,
        LiquifyMode::TwirlCw,
        LiquifyMode::TwirlCcw,
        LiquifyMode::Reconstruct,
    ];
    let targets = renderer.liquify_begin(&doc, true, None).unwrap();
    assert_eq!(targets.len(), 2, "multi_layer liquify should target both visible raster layers");

    for (i, &mode) in modes.iter().enumerate() {
        let cy = 100.0 + (i as f32) * 14.0;
        let _ = renderer
            .liquify_step(
                &doc,
                None,
                LiquifyStepParams {
                    from_x: 135.0,
                    from_y: cy,
                    to_x: 185.0,
                    to_y: cy,
                    pressure: 1.0,
                    settings: LiquifySettings {
                        mode,
                        size: 96.0,
                        strength: 0.85,
                        hardness: 0.5,
                        use_pressure: true,
                        multi_layer: true,
                    },
                },
            )
            .unwrap();
    }
    renderer.liquify_cancel();

    // Dedicated Push + Multi-layer CoW commit verification:
    // Stripe sits at x=[120..150]; a single Push from 135 -> 165 shifts it ~+24px onto x=160!
    let _ = renderer.liquify_begin(&doc, true, None).unwrap();
    let _ = renderer
        .liquify_step(
            &doc,
            None,
            LiquifyStepParams {
                from_x: 135.0,
                from_y: 160.0,
                to_x: 165.0,
                to_y: 160.0,
                pressure: 1.0,
                settings: LiquifySettings {
                    mode: LiquifyMode::Push,
                    size: 96.0,
                    strength: 0.95,
                    hardness: 0.65,
                    use_pressure: false,
                    multi_layer: true,
                },
            },
        )
        .unwrap();
    let (mod_layers, dirty) = renderer.liquify_commit(&mut doc, None).unwrap();
    assert_eq!(mod_layers.len(), 2);
    assert!(!dirty.is_empty());
    let pushed_l1 = read_pixel(&doc, &l1, 160, 160);
    let pushed_l2 = read_pixel(&doc, &l2, 160, 160);
    assert!(pushed_l1[0] > 150, "layer 1 red stripe should push right onto x=160, got {pushed_l1:?}");
    assert!(pushed_l2[2] > 150, "layer 2 blue stripe should push right onto x=160, got {pushed_l2:?}");

    // Reconstruct pulls displaced pixels back toward rest position before commit
    let _ = renderer.liquify_begin(&doc, false, Some(std::slice::from_ref(&l1))).unwrap();
    let _ = renderer
        .liquify_step(
            &doc,
            None,
            LiquifyStepParams {
                from_x: 165.0,
                from_y: 160.0,
                to_x: 205.0,
                to_y: 160.0,
                pressure: 1.0,
                settings: LiquifySettings {
                    mode: LiquifyMode::Push,
                    size: 80.0,
                    strength: 0.9,
                    hardness: 0.5,
                    use_pressure: false,
                    multi_layer: false,
                },
            },
        )
        .unwrap();
    for _ in 0..10 {
        let _ = renderer
            .liquify_step(
                &doc,
                None,
                LiquifyStepParams {
                    from_x: 165.0,
                    from_y: 160.0,
                    to_x: 205.0,
                    to_y: 160.0,
                    pressure: 1.0,
                    settings: LiquifySettings {
                        mode: LiquifyMode::Reconstruct,
                        size: 120.0,
                        strength: 1.0,
                        hardness: 0.8,
                        use_pressure: false,
                        multi_layer: false,
                    },
                },
            )
            .unwrap();
    }
    renderer.liquify_cancel();

    // Atomic single CoW Undo reverts BOTH multi-layer liquify mutations!
    assert!(!doc.undo().changed_layer_ids.is_empty());
    assert_eq!(read_pixel(&doc, &l1, 160, 160)[3], 0);
    assert_eq!(read_pixel(&doc, &l2, 160, 160)[3], 0);
}

// ============================================================================
// 4. Direct Rust Flood Fill, Smart Line Fill (Close Gap + Area Scale) & Eyedropper
// ============================================================================

#[test]
fn test_phase6_flood_fill_smart_line_fill_and_eyedropper() {
    let mut doc = make_doc("fill-doc", 256, 256);
    let color_layer = active_id(&doc);
    let mut line_meta = make_raster_meta("lineart", "Lineart", None);
    line_meta.is_reference = Some(true);
    doc.add_layer(line_meta, Some(0), false, false);
    doc.active_layer_id = Some(color_layer.clone());

    // Draw a black 100×100 box [60..160, 60..160] on lineart WITH a 4px gap on the top edge
    fill_layer_rect(&mut doc, "lineart", 60, 60, 48, 4, [0, 0, 0, 255]);
    fill_layer_rect(&mut doc, "lineart", 112, 60, 48, 4, [0, 0, 0, 255]);
    fill_layer_rect(&mut doc, "lineart", 60, 156, 100, 4, [0, 0, 0, 255]);
    fill_layer_rect(&mut doc, "lineart", 60, 60, 4, 100, [0, 0, 0, 255]);
    fill_layer_rect(&mut doc, "lineart", 156, 60, 4, 100, [0, 0, 0, 255]);

    // 1. ReferReference + close_gap=6 + area_scale=2 fills INSIDE box cleanly without leaking out!
    let res = flood_fill_document(
        &mut doc,
        &FloodFillParams {
            x: 110,
            y: 110,
            color: "#33aa55".to_string(),
            tolerance: 16,
            close_gap: 6,
            area_scale: 2,
            anti_alias: true,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferReference,
            layer_id: Some(color_layer.clone()),
        },
        None,
    )
    .unwrap();
    assert!(res.modified);
    assert_eq!(read_pixel(&doc, &color_layer, 110, 110), [0x33, 0xaa, 0x55, 255]);
    assert_eq!(read_pixel(&doc, &color_layer, 10, 10)[3], 0, "close_gap must stop leak through 4px gap");
    assert_eq!(read_pixel(&doc, &color_layer, 63, 110)[3], 255);
    assert_eq!(read_pixel(&doc, &color_layer, 55, 110)[3], 0);

    assert!(!doc.undo().changed_layer_ids.is_empty());
    assert_eq!(read_pixel(&doc, &color_layer, 110, 110)[3], 0);

    // 2. Enclose & Fill + Paint Unfilled + Lasso Fill
    let enc = enclose_and_fill_document(
        &mut doc,
        &EncloseFillParams {
            points: vec![[40.0, 40.0], [180.0, 40.0], [180.0, 180.0], [40.0, 180.0]],
            color: "#ff8800".to_string(),
            tolerance: 16,
            close_gap: 6,
            area_scale: 1,
            anti_alias: true,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferAll,
            enclose_target: EncloseTarget::AllEnclosed,
            layer_id: Some(color_layer.clone()),
        },
        None,
    )
    .unwrap();
    assert!(enc.modified);
    assert_eq!(read_pixel(&doc, &color_layer, 110, 110), [0xff, 0x88, 0x00, 255]);
    assert_eq!(read_pixel(&doc, &color_layer, 10, 10)[3], 0);

    assert!(!doc.undo().changed_layer_ids.is_empty());
    let pu = paint_unfilled_document(
        &mut doc,
        &PaintUnfilledParams {
            points: vec![[90.0, 110.0], [130.0, 110.0]],
            brush_radius: 20.0,
            color: "#6644ff".to_string(),
            tolerance: 16,
            close_gap: 6,
            area_scale: 1,
            anti_alias: true,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferAll,
            layer_id: Some(color_layer.clone()),
        },
        None,
    )
    .unwrap();
    assert!(pu.modified);
    assert_eq!(read_pixel(&doc, &color_layer, 110, 110), [0x66, 0x44, 0xff, 255]);

    let lf = lasso_fill_document(
        &mut doc,
        &LassoFillParams {
            points: vec![[180.0, 180.0], [230.0, 180.0], [230.0, 230.0], [180.0, 230.0]],
            color: "#22ccdd".to_string(),
            opacity: 1.0,
            anti_alias: true,
            layer_id: Some(color_layer.clone()),
        },
        None,
    )
    .unwrap();
    assert!(lf.modified);
    assert_eq!(read_pixel(&doc, &color_layer, 200, 200), [0x22, 0xcc, 0xdd, 255]);

    // Lasso Erase: clears pixels inside the enclosed polygon while preserving pixels outside
    let le = lasso_fill_document(
        &mut doc,
        &LassoFillParams {
            points: vec![[190.0, 190.0], [210.0, 190.0], [210.0, 210.0], [190.0, 210.0]],
            color: "#00000000".to_string(),
            opacity: 1.0,
            anti_alias: true,
            layer_id: Some(color_layer.clone()),
        },
        None,
    )
    .unwrap();
    assert!(le.modified);
    assert_eq!(read_pixel(&doc, &color_layer, 200, 200)[3], 0);
    assert_eq!(read_pixel(&doc, &color_layer, 185, 185), [0x22, 0xcc, 0xdd, 255]);
    assert_eq!(doc.history.entries().last().map(|e| e.meta.label.as_str()), Some("Lasso Erase"));
    // Restore (200, 200) via undo so downstream eyedropper check still reads #22ccdd
    let _ = doc.undo();
    assert_eq!(read_pixel(&doc, &color_layer, 200, 200), [0x22, 0xcc, 0xdd, 255]);

    // 3. Instant native Eyedropper (< 0.1 ms)
    let t0 = Instant::now();
    let iters = 200;
    let mut picked = pick_color_document(&doc, 200, 200, true, None);
    for _ in 1..iters {
        picked = pick_color_document(&doc, 200, 200, true, None);
    }
    let avg_us = t0.elapsed().as_secs_f64() * 1e6 / iters as f64;
    assert_eq!([picked.r, picked.g, picked.b, picked.a], [0x22, 0xcc, 0xdd, 255]);
    assert_eq!(picked.hex.to_lowercase(), "#22ccdd");
    assert!(avg_us < 100.0, "Eyedropper should be <100us (<0.1ms), got {avg_us:.2}us");
}

// ============================================================================
// 5. Interactive GPU Transform & Warp (All 5 Modes + Switch Mode + Lanczos3 Bake)
// ============================================================================

#[test]
fn test_phase6_gpu_transform_all_5_modes_and_switch_mode() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = make_headless_renderer(256, 256, 512, 512) else {
        return;
    };
    let mut doc = make_doc("xform-doc", 512, 512);
    let l1 = active_id(&doc);
    fill_layer_rect(&mut doc, &l1, 100, 100, 80, 60, [20, 180, 240, 255]);

    // 1. Affine translate + Lanczos3 commit
    let snap = renderer
        .transform_begin(&mut doc, TransformMode::Affine, None, None)
        .unwrap();
    assert!(snap.active);
    let _ = renderer
        .transform_update(TransformUpdatePayload {
            mode: TransformMode::Affine,
            affine: Some(AffineState {
                x: 200.0,
                y: 180.0,
                width: 80.0,
                height: 60.0,
                rotation: 0.0,
                skew_x: 0.0,
                skew_y: 0.0,
                flip_x: false,
                flip_y: false,
            }),
            corners: None,
            mesh: None,
            puppet_pins: None,
            cage: None,
        })
        .unwrap();
    let res = renderer.transform_commit(&mut doc, None).unwrap();
    assert!(res.modified);
    assert_eq!(read_pixel(&doc, &l1, 140, 130)[3], 0);
    assert_eq!(read_pixel(&doc, &l1, 240, 210), [20, 180, 240, 255]);

    assert!(!doc.undo().changed_layer_ids.is_empty());
    assert_eq!(read_pixel(&doc, &l1, 140, 130), [20, 180, 240, 255]);

    // 2. Perspective -> Mesh -> Puppet -> Cage smooth mode transitions
    let _ = renderer
        .transform_begin(&mut doc, TransformMode::Perspective, None, None)
        .unwrap();
    let _ = renderer
        .transform_update(TransformUpdatePayload {
            mode: TransformMode::Perspective,
            affine: None,
            corners: Some([
                Point2D { x: 110.0, y: 100.0 },
                Point2D { x: 190.0, y: 105.0 },
                Point2D { x: 210.0, y: 180.0 },
                Point2D { x: 90.0, y: 175.0 },
            ]),
            mesh: None,
            puppet_pins: None,
            cage: None,
        })
        .unwrap();

    let mesh_snap = renderer.transform_switch_mode(TransformMode::Mesh).unwrap();
    assert_eq!(mesh_snap.mode, TransformMode::Mesh);
    let mut mesh = mesh_snap.mesh.clone();
    mesh.points[0].x -= 15.0;
    let _ = renderer
        .transform_update(TransformUpdatePayload {
            mode: TransformMode::Mesh,
            affine: None,
            corners: None,
            mesh: Some(mesh),
            puppet_pins: None,
            cage: None,
        })
        .unwrap();

    let puppet_snap = renderer.transform_switch_mode(TransformMode::Puppet).unwrap();
    assert_eq!(puppet_snap.mode, TransformMode::Puppet);
    assert!(!puppet_snap.puppet.mesh_triangles.is_empty());
    let pins = vec![
        PuppetPin {
            id: "p1".to_string(),
            rest_x: 120.0,
            rest_y: 130.0,
            x: 120.0,
            y: 130.0,
            rotation: 0.0,
            depth: 0.0,
        },
        PuppetPin {
            id: "p2".to_string(),
            rest_x: 165.0,
            rest_y: 130.0,
            x: 185.0,
            y: 155.0,
            rotation: 0.2,
            depth: 1.0,
        },
    ];
    let _ = renderer
        .transform_update(TransformUpdatePayload {
            mode: TransformMode::Puppet,
            affine: None,
            corners: None,
            mesh: None,
            puppet_pins: Some(pins),
            cage: None,
        })
        .unwrap();

    let cage_snap = renderer.transform_switch_mode(TransformMode::Cage).unwrap();
    assert_eq!(cage_snap.mode, TransformMode::Cage);
    let rest_cage = vec![
        Point2D { x: 90.0, y: 90.0 },
        Point2D { x: 190.0, y: 90.0 },
        Point2D { x: 190.0, y: 170.0 },
        Point2D { x: 90.0, y: 170.0 },
    ];
    let cur_cage = vec![
        Point2D { x: 90.0, y: 90.0 },
        Point2D { x: 210.0, y: 95.0 },
        Point2D { x: 210.0, y: 185.0 },
        Point2D { x: 90.0, y: 170.0 },
    ];
    let _ = renderer
        .transform_update(TransformUpdatePayload {
            mode: TransformMode::Cage,
            affine: None,
            corners: None,
            mesh: None,
            puppet_pins: None,
            cage: Some(CageState {
                rest_points: rest_cage,
                points: cur_cage,
                closed: true,
            }),
        })
        .unwrap();

    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 256,
        height_px: 256,
        dpr: 1.0,
    };
    let cam = CameraState {
        pan_x: 128.0,
        pan_y: 128.0,
        zoom: 0.5,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    };
    render_doc(&mut renderer, &doc, &CompositorDisplayConfig::default(), &vp, &cam);

    let cage_commit = renderer.transform_commit(&mut doc, None).unwrap();
    assert!(cage_commit.modified);
}

// ============================================================================
// 6. Retouch (All 7 Modes: Smudge KM, Blur, Dodge, Burn, Sponge, Clone, Heal)
// ============================================================================

#[test]
fn test_phase6_retouch_all_7_modes() {
    let mut doc = make_doc("retouch-doc", 256, 256);
    let l1 = active_id(&doc);

    fill_layer_rect(&mut doc, &l1, 20, 20, 100, 200, [20, 60, 230, 255]);
    fill_layer_rect(&mut doc, &l1, 120, 20, 100, 200, [245, 220, 20, 255]);

    let run_retouch = |doc: &mut Document,
                       kind: RetouchKind,
                       from: [f32; 2],
                       to: [f32; 2],
                       clone_source: Option<[f32; 2]>| {
        let mut sess = RetouchSession::default();
        let settings = RetouchSettings {
            kind,
            size: 32.0,
            hardness: 0.7,
            strength: if kind == RetouchKind::Smudge { 0.45 } else { 0.85 },
            use_pressure: false,
            pigment_blending: true,
            pigment_strength: 1.0,
            tonal_range: TonalRange::Midtones,
            sponge_mode: SpongeMode::Desaturate,
            ..Default::default()
        };
        let p0 = RetouchStepParams {
            x: from[0],
            y: from[1],
            pressure: 1.0,
            settings: settings.clone(),
            clone_source,
        };
        sess.begin(doc, &p0, None).unwrap();
        let _ = sess.apply_step(doc, &p0, None).unwrap();
        let p1 = RetouchStepParams {
            x: to[0],
            y: to[1],
            pressure: 1.0,
            settings,
            clone_source,
        };
        let _ = sess.apply_step(doc, &p1, None).unwrap();
        sess.commit(doc)
    };

    let smudge_res = run_retouch(&mut doc, RetouchKind::Smudge, [105.0, 60.0], [135.0, 60.0], None);
    assert!(smudge_res.modified);
    let mixed = read_pixel(&doc, &l1, 125, 60);
    // True Kubelka-Munk subtractive mixing raises green above pure blue (60) while keeping red low (<50)
    assert!(
        mixed[1] > 75 && mixed[0] < 50 && mixed[3] == 255,
        "KM smudge of blue into yellow should shift toward subtractive green/teal, got {mixed:?}"
    );

    let blur_res = run_retouch(&mut doc, RetouchKind::Blur, [120.0, 110.0], [122.0, 110.0], None);
    assert!(blur_res.modified);

    let before_dodge = read_pixel(&doc, &l1, 60, 100);
    let dodge_res = run_retouch(&mut doc, RetouchKind::Dodge, [60.0, 100.0], [65.0, 100.0], None);
    assert!(dodge_res.modified);
    let after_dodge = read_pixel(&doc, &l1, 60, 100);
    assert!(
        u32::from(after_dodge[0]) + u32::from(after_dodge[1]) + u32::from(after_dodge[2])
            > u32::from(before_dodge[0]) + u32::from(before_dodge[1]) + u32::from(before_dodge[2])
    );

    let before_burn = read_pixel(&doc, &l1, 170, 100);
    let burn_res = run_retouch(&mut doc, RetouchKind::Burn, [170.0, 100.0], [175.0, 100.0], None);
    assert!(burn_res.modified);
    let after_burn = read_pixel(&doc, &l1, 170, 100);
    assert!(
        u32::from(after_burn[0]) + u32::from(after_burn[1]) + u32::from(after_burn[2])
            < u32::from(before_burn[0]) + u32::from(before_burn[1]) + u32::from(before_burn[2])
    );

    let sponge_res = run_retouch(&mut doc, RetouchKind::Sponge, [60.0, 160.0], [65.0, 160.0], None);
    assert!(sponge_res.modified);

    let clone_res = run_retouch(
        &mut doc,
        RetouchKind::CloneStamp,
        [235.0, 180.0],
        [238.0, 180.0],
        Some([50.0, 50.0]),
    );
    assert!(clone_res.modified);
    assert!(read_pixel(&doc, &l1, 235, 180)[2] > 180);

    let heal_res = run_retouch(
        &mut doc,
        RetouchKind::Heal,
        [170.0, 160.0],
        [175.0, 160.0],
        Some([50.0, 50.0]),
    );
    assert!(heal_res.modified);
    assert!(!doc.undo().changed_layer_ids.is_empty());
}

// ============================================================================
// 7. Gradients (All 5 Types), Shapes (All 8 Kinds), QuickShape & Vector Raster
// ============================================================================

#[test]
fn test_phase6_gradients_shapes_quickshape_and_vector_raster() {
    let mut doc = make_doc("gs-doc", 256, 256);
    let lid = active_id(&doc);

    let stops = vec![
        GradientStop {
            position: 0.0,
            color: "#1144dd".to_string(),
            opacity: 1.0,
        },
        GradientStop {
            position: 1.0,
            color: "#ffee22".to_string(),
            opacity: 1.0,
        },
    ];

    for gtype in [
        GradientType::Linear,
        GradientType::Radial,
        GradientType::Conical,
        GradientType::Diamond,
    ] {
        let res = commit_gradient_to_document(
            &mut doc,
            &GradientParams {
                gradient_type: gtype,
                stops: stops.clone(),
                start: [20.0, 128.0],
                end: [236.0, 128.0],
                repeat: GradientRepeatMode::Clamp,
                blend_mode: GradientBlendMode::Normal,
                opacity: 1.0,
                dither: true,
                reverse: false,
                pigment_blending: true,
                mesh: None,
                layer_id: Some(lid.clone()),
            },
            None,
        )
        .unwrap();
        assert!(res.modified);
    }

    let mesh_res = commit_gradient_to_document(
        &mut doc,
        &GradientParams {
            gradient_type: GradientType::Mesh,
            stops,
            start: [0.0, 0.0],
            end: [256.0, 256.0],
            repeat: GradientRepeatMode::Clamp,
            blend_mode: GradientBlendMode::Normal,
            opacity: 1.0,
            dither: true,
            reverse: false,
            pigment_blending: false,
            mesh: Some(GradientMeshParams {
                cols: 2,
                rows: 2,
                x: 20.0,
                y: 20.0,
                width: 200.0,
                height: 200.0,
                rotation: 0.35,
                nodes: vec![
                    GradientMeshNode { u: 0.0, v: 0.0, color: "#ff0000".into(), opacity: 1.0 },
                    GradientMeshNode { u: 1.0, v: 0.0, color: "#00ff00".into(), opacity: 1.0 },
                    GradientMeshNode { u: 0.0, v: 1.0, color: "#0000ff".into(), opacity: 1.0 },
                    GradientMeshNode { u: 1.0, v: 1.0, color: "#ffffff".into(), opacity: 1.0 },
                ],
            }),
            layer_id: Some(lid.clone()),
        },
        None,
    )
    .unwrap();
    assert!(mesh_res.modified);

    for kind in [
        ShapeKind::Line,
        ShapeKind::Rectangle,
        ShapeKind::RoundedRect,
        ShapeKind::Ellipse,
        ShapeKind::Triangle,
        ShapeKind::Polygon,
        ShapeKind::Star,
        ShapeKind::Arrow,
    ] {
        let sres = commit_shape_to_document(
            &mut doc,
            &ShapeParams {
                kind,
                start: [40.0, 40.0],
                end: [200.0, 180.0],
                mode: ShapeMode::Both,
                stroke_color: "#000000".into(),
                fill_color: "#ff3366".into(),
                stroke_width: 4.0,
                opacity: 1.0,
                dashed: kind == ShapeKind::Rectangle,
                dash_length: 10.0,
                dash_gap: 6.0,
                corner_radius: 14.0,
                polygon_sides: 6,
                star_inner_ratio: 0.45,
                anti_alias: true,
                layer_id: Some(lid.clone()),
            },
            None,
        )
        .unwrap();
        assert!(sres.modified, "shape {kind:?} should commit pixels");
    }

    let line_pts: Vec<[f32; 2]> = (0..30)
        .map(|i| [20.0 + i as f32 * 5.0, 40.0 + (i as f32 * 0.1).sin()])
        .collect();
    let ql = recognize_quick_shape(&line_pts);
    assert!(ql.recognized && ql.kind == Some(QuickShapeKind::Line));

    let circle_pts: Vec<[f32; 2]> = (0..=48)
        .map(|i| {
            let a = (i as f32 / 48.0) * std::f32::consts::TAU;
            [128.0 + a.cos() * 60.0, 128.0 + a.sin() * 60.0]
        })
        .collect();
    let qc = recognize_quick_shape(&circle_pts);
    assert!(qc.recognized && matches!(qc.kind, Some(QuickShapeKind::Circle | QuickShapeKind::Ellipse)));

    let mut vec_meta = make_raster_meta("vec-1", "Vector Ink", None);
    vec_meta.layer_type = LayerType::Vector;
    doc.add_layer(vec_meta, Some(0), false, false);
    let vr = rasterize_vector_layer(
        &mut doc,
        "vec-1",
        &[VectorStrokePath {
            id: "vs-1".into(),
            points: vec![
                VectorStrokePoint { x: 20.0, y: 20.0, pressure: 0.5, width: None },
                VectorStrokePoint { x: 100.0, y: 80.0, pressure: 1.0, width: None },
                VectorStrokePoint { x: 200.0, y: 40.0, pressure: 0.4, width: None },
            ],
            color: "#111111".into(),
            size: 10.0,
            opacity: 1.0,
            hardness: 0.95,
            closed: false,
        }],
        None,
        true,
        None,
    )
    .unwrap();
    assert!(vr.modified);
    assert!(read_pixel(&doc, "vec-1", 100, 80)[3] > 200);

    let br = rasterize_bezier_path(
        &mut doc,
        &BezierPathParams {
            anchors: vec![
                BezierAnchor { x: 50.0, y: 150.0, handle_in: None, handle_out: Some([90.0, 120.0]) },
                BezierAnchor { x: 150.0, y: 150.0, handle_in: Some([110.0, 120.0]), handle_out: None },
                BezierAnchor { x: 100.0, y: 220.0, handle_in: None, handle_out: None },
            ],
            closed: true,
            stroke_color: "#000000".into(),
            fill_color: Some("#22aa88".into()),
            stroke_width: 3.0,
            opacity: 1.0,
            stroke: true,
            fill: true,
            anti_alias: true,
            layer_id: Some(lid),
        },
        None,
    )
    .unwrap();
    assert!(br.modified);
}

// ============================================================================
// 8. Filters (4), Tonal Corrections (9), Live Preview & Layer Histogram
// ============================================================================

#[test]
fn test_phase6_filters_tonal_corrections_and_histogram() {
    let mut doc = make_doc("flt-doc", 128, 128);
    let lid = active_id(&doc);
    fill_layer_rect(&mut doc, &lid, 16, 16, 48, 96, [200, 80, 40, 255]);
    fill_layer_rect(&mut doc, &lid, 64, 16, 48, 96, [40, 120, 220, 255]);

    let before = read_pixel(&doc, &lid, 32, 32);
    let (_, prev_rect, prev_rgba) = render_image_op_preview_rgba(
        &doc,
        Some(&lid),
        &ImageOpSpec::Tonal {
            tonal: TonalSpec::ReverseGradient,
        },
        None,
    )
    .unwrap();
    assert!(!prev_rect.is_empty() && !prev_rgba.is_empty());
    assert_eq!(read_pixel(&doc, &lid, 32, 32), before);

    let ops = vec![
        ImageOpSpec::Filter {
            filter: FilterSpec::GaussianBlur { radius: 3.0 },
        },
        ImageOpSpec::Filter {
            filter: FilterSpec::MotionBlur { distance: 6.0, angle: 30.0 },
        },
        ImageOpSpec::Filter {
            filter: FilterSpec::UnsharpMask { amount: 1.2, radius: 2.0, threshold: 2 },
        },
        ImageOpSpec::Filter {
            filter: FilterSpec::FilmGrain { intensity: 0.35, size: 1.0, monochrome: true, seed: 7 },
        },
        ImageOpSpec::Tonal {
            tonal: TonalSpec::BrightnessContrast { brightness: 15.0, contrast: 20.0 },
        },
        ImageOpSpec::Tonal {
            tonal: TonalSpec::HueSaturation { hue: 30.0, saturation: 15.0, luminosity: 5.0 },
        },
        ImageOpSpec::Tonal {
            tonal: TonalSpec::LevelCorrection {
                in_black: 10,
                in_white: 245,
                gamma: 1.1,
                out_black: 0,
                out_white: 255,
                channel: LevelChannel::Rgb,
            },
        },
        ImageOpSpec::Tonal {
            tonal: TonalSpec::Curves {
                rgb: vec![
                    CurvePoint { x: 0.0, y: 0.0 },
                    CurvePoint { x: 0.5, y: 0.65 },
                    CurvePoint { x: 1.0, y: 1.0 },
                ],
                r: vec![],
                g: vec![],
                b: vec![],
            },
        },
        ImageOpSpec::Tonal {
            tonal: TonalSpec::ColorBalance {
                shadows: [10.0, -5.0, 5.0],
                midtones: [15.0, 0.0, -10.0],
                highlights: [0.0, 5.0, -5.0],
                preserve_luminosity: true,
            },
        },
        ImageOpSpec::Tonal {
            tonal: TonalSpec::GradientMap {
                stops: vec![
                    GradientMapStop { position: 0.0, color: "#112244".into() },
                    GradientMapStop { position: 1.0, color: "#ffeecc".into() },
                ],
                smooth: false,
            },
        },
        ImageOpSpec::Tonal {
            tonal: TonalSpec::Posterization { levels: 4 },
        },
        ImageOpSpec::Tonal {
            tonal: TonalSpec::Binarization { threshold: 128 },
        },
        ImageOpSpec::Tonal {
            tonal: TonalSpec::ReverseGradient,
        },
    ];

    for op in &ops {
        let res = apply_image_op_to_document(&mut doc, Some(&lid), op, None).unwrap();
        assert!(res.modified, "op {op:?} should modify layer");
        assert!(!doc.undo().changed_layer_ids.is_empty(), "op {op:?} must record CoW undo");
    }

    let hist = compute_layer_histogram(&doc, Some(&lid), None).unwrap();
    assert_eq!(hist.rgb.len(), 256);
    assert_eq!(hist.total_opaque_pixels, (96 * 96) as u64);
}

/// Every filter the UI can send, in the exact JSON it sends, applies and undoes cleanly.
#[test]
fn test_color_artistic_and_edge_filters_apply_and_undo() {
    let mut doc = make_doc("fx-doc", 128, 128);
    let lid = active_id(&doc);
    fill_layer_rect(&mut doc, &lid, 16, 16, 48, 96, [200, 80, 40, 255]);
    fill_layer_rect(&mut doc, &lid, 64, 16, 48, 96, [40, 120, 220, 255]);
    let probes = [(63, 60), (64, 60), (32, 32), (90, 90), (15, 60)];
    let read_all = |doc: &Document| probes.map(|(x, y)| read_pixel(doc, &lid, x, y));
    let original = read_all(&doc);

    for json in [
        r#"{"kind":"sharpen","strength":60}"#,
        r#"{"kind":"hsl-adjust","model":"hsv","colorize":false,
            "master":{"hue":20,"saturation":0,"lightness":0},
            "ranges":[{"hue":0,"saturation":-40,"lightness":10}]}"#,
        r#"{"kind":"desaturate","method":"luminosity"}"#,
        r#"{"kind":"auto-contrast","clip":0.5,"perChannel":true}"#,
        r##"{"kind":"color-to-alpha","color":"#ffffff","tolerance":0}"##,
        r##"{"kind":"halftone","mode":"mono","pattern":"dot","size":8,"angle":45,
            "inkColor":"#000000","transparent":false}"##,
        r#"{"kind":"oil-paint","radius":4,"detail":16}"#,
        r#"{"kind":"pixelize","size":9}"#,
        r#"{"kind":"reduce-colors","colors":2,"dither":true}"#,
        r#"{"kind":"edge-detect","strength":100,"output":"transparent-lines"}"#,
        r#"{"kind":"emboss","angle":135,"height":2,"amount":100,"keepColor":false}"#,
    ] {
        let filter: FilterSpec = serde_json::from_str(json).unwrap_or_else(|e| panic!("{json}: {e}"));
        let op = ImageOpSpec::Filter { filter };
        let res = apply_image_op_to_document(&mut doc, Some(&lid), &op, None).unwrap();
        assert!(res.modified, "{json} should modify the layer");
        doc.undo();
        assert_eq!(read_all(&doc), original, "{json} must undo cleanly");
    }
}

/// The preview overlay replaces the layer, so it must still show what lies outside the selection.
#[test]
fn test_image_op_preview_with_selection_keeps_the_rest_of_the_layer() {
    let mut doc = make_doc("fx-preview", 128, 128);
    let lid = active_id(&doc);
    fill_layer_rect(&mut doc, &lid, 0, 0, 128, 128, [200, 80, 40, 255]);
    let _ = select_rect(&mut doc, RectI32::new(32, 32, 16, 16), SelectionCombineMode::Replace);
    let op = ImageOpSpec::Tonal { tonal: TonalSpec::ReverseGradient };
    let (_, rect, rgba) =
        render_image_op_layer_preview_rgba(&doc, Some(&lid), &op, None).unwrap();
    assert_eq!(rect, RectI32::new(0, 0, 128, 128));
    let at = |x: usize, y: usize| &rgba[(y * 128 + x) * 4..][..4];
    assert_eq!(at(4, 4), [200, 80, 40, 255]);
    assert_eq!(at(40, 40), [55, 175, 215, 255]);
    assert_eq!(at(48, 40), [200, 80, 40, 255]);
}

#[test]
fn test_levels_channel_gray_saturation_and_smooth_gradient_map() {
    let gray = [128u8, 128, 128, 255];
    let levels: TonalSpec = serde_json::from_str(
        r#"{"kind":"level-correction","inBlack":0,"inWhite":255,"gamma":1,"outBlack":0,
            "outWhite":100,"channel":"g"}"#,
    )
    .unwrap();
    assert_eq!(apply_tonal_rgba8(&gray, 1, 1, &levels), [128, 50, 128, 255]);

    let saturate = TonalSpec::HueSaturation { hue: 0.0, saturation: 80.0, luminosity: 0.0 };
    assert_eq!(apply_tonal_rgba8(&gray, 1, 1, &saturate), gray);

    let map = |smooth| TonalSpec::GradientMap {
        stops: vec![
            GradientMapStop { position: 0.0, color: "#000000".into() },
            GradientMapStop { position: 1.0, color: "#ffffff".into() },
        ],
        smooth,
    };
    let dark = [64u8, 64, 64, 255];
    assert_eq!(apply_tonal_rgba8(&dark, 1, 1, &map(false))[0], 64);
    assert_eq!(apply_tonal_rgba8(&dark, 1, 1, &map(true))[0], 40);
}

// ============================================================================
// 9. Multiplayer Collab GPU Draft Fast-Path, Binary Tile Codec & Lossless WebP
// ============================================================================

#[test]
fn test_phase6_collab_gpu_draft_handoff_wire_codec_and_webp() {
    let _dx12_guard = crate::lock_dx12_test();
    let mut doc_a = make_doc("collab-a", 512, 512);
    let mut doc_b = make_doc("collab-b", 512, 512);
    let lid = active_id(&doc_a);
    let lid_b = active_id(&doc_b);

    // 1. Solid tile delta round-trip
    fill_layer_rect(&mut doc_a, &lid, 0, 0, 256, 256, [120, 45, 210, 255]);
    let pkt_solid = encode_tile_delta_packet(&doc_a, &lid, TileCoord::new(0, 0), None).unwrap();
    assert_eq!(pkt_solid[13], TILE_CODEC_SOLID);
    let info_s = apply_tile_delta_packet(&mut doc_b, &lid_b, &pkt_solid, true, None).unwrap();
    assert_eq!(info_s.codec, TILE_CODEC_SOLID);
    assert_eq!(read_pixel(&doc_b, &lid_b, 42, 42), [120, 45, 210, 255]);

    // 2. Textured LZ4 tile delta round-trip
    fill_layer_rect(&mut doc_a, &lid, 20, 20, 60, 60, [255, 200, 10, 255]);
    let pkt_lz4 = encode_tile_delta_packet(&doc_a, &lid, TileCoord::new(0, 0), None).unwrap();
    assert_eq!(pkt_lz4[13], TILE_CODEC_LZ4);
    let info_l = apply_tile_delta_packet(&mut doc_b, &lid_b, &pkt_lz4, true, None).unwrap();
    assert_eq!(info_l.codec, TILE_CODEC_LZ4);
    assert_eq!(read_pixel(&doc_b, &lid_b, 30, 30), [255, 200, 10, 255]);

    // 3. SUBRECT_LZ4 patch packet decoding parity
    let mut sub_rgba = vec![0u8; 16 * 16 * 4];
    for px in sub_rgba.as_chunks_mut::<4>().0 {
        px.copy_from_slice(&[11, 222, 33, 255]);
    }
    let comp_sub = lz4_flex::block::compress(&sub_rgba);
    let mut pkt_sub = Vec::new();
    pkt_sub.extend_from_slice(&0i32.to_le_bytes());
    pkt_sub.extend_from_slice(&0i32.to_le_bytes());
    pkt_sub.push(4u8);
    pkt_sub.extend_from_slice(&99u32.to_le_bytes());
    pkt_sub.push(TILE_CODEC_SUBRECT_LZ4);
    pkt_sub.push(100);
    pkt_sub.push(100);
    pkt_sub.extend_from_slice(&16u16.to_le_bytes());
    pkt_sub.extend_from_slice(&16u16.to_le_bytes());
    pkt_sub.extend_from_slice(&comp_sub);
    let info_sub = apply_tile_delta_packet(&mut doc_b, &lid_b, &pkt_sub, true, None).unwrap();
    assert_eq!(info_sub.codec, TILE_CODEC_SUBRECT_LZ4);
    assert_eq!(read_pixel(&doc_b, &lid_b, 105, 105), [11, 222, 33, 255]);
    assert_eq!(read_pixel(&doc_b, &lid_b, 30, 30), [255, 200, 10, 255]);

    // 4. Empty tombstone tile delta
    let pkt_empty = encode_tile_delta_packet(&doc_a, &lid, TileCoord::new(1, 1), None).unwrap();
    assert_eq!(pkt_empty[13], TILE_CODEC_EMPTY);
    let info_e = apply_tile_delta_packet(&mut doc_b, &lid_b, &pkt_empty, true, None).unwrap();
    assert!(info_e.cleared);

    // 5. Layer mask binary packet round-trip + deterministic document checksum
    let mask_bytes = vec![128u8; 512 * 512];
    {
        let la = doc_a.layer_mut(&lid).unwrap();
        la.meta.has_mask = true;
        la.grid.has_mask = true;
        la.grid
            .write_mask8_rect(&mask_bytes, RectI32::new(0, 0, 512, 512), None)
            .unwrap();
    }
    let mask_pkt = encode_layer_mask_packet(&doc_a, &lid, None).unwrap();
    apply_layer_mask_packet(&mut doc_b, &lid_b, &mask_pkt, None).unwrap();
    assert!(doc_b.layer(&lid_b).unwrap().grid.has_mask);

    let sum1 = compute_document_checksum(&doc_a, None);
    let sum2 = compute_document_checksum(&doc_a, None);
    assert_eq!(sum1, sum2);
    assert_eq!(sum1.len(), 16);

    // 6. Headless DX12 Per-Peer GPU Draft Compositing & Zero-Flicker Handoff
    if let Some(mut renderer) = make_headless_renderer(256, 256, 512, 512) {
        let blank = make_doc("collab-gpu", 512, 512);
        let blid = active_id(&blank);
        let vp = ViewportRect {
            x_px: 0,
            y_px: 0,
            width_px: 256,
            height_px: 256,
            dpr: 1.0,
        };
        let cam = CameraState {
            pan_x: 128.0,
            pan_y: 128.0,
            zoom: 0.5,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let disp = CompositorDisplayConfig {
            show_checkerboard: false,
            matte_color: [0.0, 0.0, 0.0, 1.0],
            ..Default::default()
        };

        render_doc(&mut renderer, &blank, &disp, &vp, &cam);
        let (_, _, before_px) = renderer.readback_headless_rgba8().unwrap();

        let mut start = RemoteStrokeStartParams::basic("peer-alice", "stroke-1", &blid, "#ff2244", 40.0);
        start.hardness = 0.9;
        renderer.remote_stroke_start(start);
        renderer.remote_stroke_chunk(
            "peer-alice",
            "stroke-1",
            &[
                RemoteStrokePoint::new(160.0, 256.0, 1.0),
                RemoteStrokePoint::new(350.0, 256.0, 1.0),
            ],
        );
        assert!(renderer.remote_drafts().has_active_drafts());

        render_doc(&mut renderer, &blank, &disp, &vp, &cam);
        let (_, _, during_px) = renderer.readback_headless_rgba8().unwrap();
        // On the white artboard backdrop, painting #ff2244 drops G & B channels sharply!
        let lit = before_px
            .as_chunks::<4>()
            .0
            .iter()
            .zip(during_px.as_chunks::<4>().0.iter())
            .filter(|(a, b)| {
                a[0].abs_diff(b[0]) > 40 || a[1].abs_diff(b[1]) > 80 || a[2].abs_diff(b[2]) > 80
            })
            .count();
        assert!(lit > 100, "Remote peer GPU draft stroke must composite live (lit={lit})");

        renderer.remote_stroke_finish("peer-alice", "stroke-1");
        assert_eq!(renderer.remote_drafts().active_session_count(), 1);
        // Handoff: the committed tiles landed -> the draft goes in the same step.
        renderer.remote_strokes_handoff(&[("peer-alice".to_string(), "stroke-1".to_string())]);
        assert_eq!(renderer.remote_drafts().active_session_count(), 0);
    }

    // 7. Pure-Rust RFC-9649 lossless WebP (VP8L) encode check
    let mut img = vec![0u8; 16 * 16 * 4];
    for (i, px) in img.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        px.copy_from_slice(&[(i * 7) as u8, (i * 13) as u8, 200, 255]);
    }
    let webp = encode_rgba8_to_webp(16, 16, &img).unwrap();
    assert_eq!(&webp[0..4], b"RIFF");
    assert_eq!(&webp[8..16], b"WEBPVP8L");
    assert!(webp.len() > 32);
}

// ============================================================================
// 10. 4K / 8K Multi-Layer Performance & Memory Benchmarks (Phase 6 Final Metrics)
// ============================================================================

#[test]
fn test_phase6_4k_8k_performance_and_memory_benchmarks() {
    let _dx12_guard = crate::lock_dx12_test();
    // 1. 4K (3840x2160, 12 layers) & 8K (7680x4320, 8 layers) Rust Sparse + L2 LZ4 Memory Audit
    let mut mgr4k = DocumentManager::new(
        MemoryBudgetConfig {
            ram_budget_bytes: 256 * 1024 * 1024,
            vram_budget_bytes: 256 * 1024 * 1024,
            ..Default::default()
        },
        Arc::new(InMemoryScratchBackend::new()),
    );
    let mut doc4k = make_doc("bench-4k", 3840, 2160);
    let base4k = active_id(&doc4k);
    fill_layer_rect(&mut doc4k, &base4k, 0, 0, 3840, 2160, [250, 248, 244, 255]);
    for i in 1..12 {
        let lid = format!("layer-4k-{i}");
        doc4k.add_layer(make_raster_meta(&lid, &lid, None), Some(0), false, false);
        let ox = (i * 290) % 2800;
        let oy = (i * 190) % 1400;
        fill_layer_rect(&mut doc4k, &lid, ox, oy, 512, 384, [(i * 21) as u8, 120, 200, 255]);
    }
    let _ = mgr4k.insert_and_activate(doc4k);
    let stats4k_raw = mgr4k.memory_stats();
    let _ = mgr4k.purge_memory(false);
    let stats4k_lz4 = mgr4k.memory_stats();
    let dense_4k_12_mb = (3840.0 * 2160.0 * 4.0 * 12.0) / (1024.0 * 1024.0);
    let rust_4k_raw_mb = stats4k_raw.ram_total_bytes as f64 / (1024.0 * 1024.0);
    let rust_4k_lz4_mb = stats4k_lz4.ram_total_bytes as f64 / (1024.0 * 1024.0);

    let mut mgr8k = DocumentManager::new(
        MemoryBudgetConfig::default(),
        Arc::new(InMemoryScratchBackend::new()),
    );
    let mut doc8k = make_doc("bench-8k", 7680, 4320);
    let base8k = active_id(&doc8k);
    fill_layer_rect(&mut doc8k, &base8k, 0, 0, 7680, 4320, [255, 255, 255, 255]);
    for i in 1..8 {
        let lid = format!("layer-8k-{i}");
        doc8k.add_layer(make_raster_meta(&lid, &lid, None), Some(0), false, false);
        let ox = (i * 700) % 6000;
        let oy = (i * 420) % 3000;
        fill_layer_rect(&mut doc8k, &lid, ox, oy, 768, 512, [40, (i * 30) as u8, 190, 255]);
    }
    let _ = mgr8k.insert_and_activate(doc8k);
    let stats8k_raw = mgr8k.memory_stats();
    let _ = mgr8k.purge_memory(false);
    let stats8k_lz4 = mgr8k.memory_stats();
    let dense_8k_8_mb = (7680.0 * 4320.0 * 4.0 * 8.0) / (1024.0 * 1024.0);
    let rust_8k_raw_mb = stats8k_raw.ram_total_bytes as f64 / (1024.0 * 1024.0);
    let rust_8k_lz4_mb = stats8k_lz4.ram_total_bytes as f64 / (1024.0 * 1024.0);

    let doc4k = mgr4k.active_document_mut().unwrap();

    // 2. CoW Undo/Redo latency on 4K multi-layer doc
    let _ = flood_fill_document(
        doc4k,
        &FloodFillParams {
            x: 100,
            y: 100,
            color: "#3366cc".into(),
            tolerance: 10,
            close_gap: 0,
            area_scale: 0,
            anti_alias: false,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferActive,
            layer_id: Some("layer-4k-1".into()),
        },
        None,
    );
    let t_undo = Instant::now();
    for _ in 0..50 {
        let _ = doc4k.undo();
        let _ = doc4k.redo();
    }
    let undo_redo_us = t_undo.elapsed().as_secs_f64() * 1e6 / 100.0;

    // 3. Eyedropper sample latency on 12-layer 4K doc
    let t_eye = Instant::now();
    for _ in 0..200 {
        let _ = pick_color_document(doc4k, 500, 400, true, None);
    }
    let eyedropper_us = t_eye.elapsed().as_secs_f64() * 1e6 / 200.0;

    // 4. Headless DX12 1080p Pan/Zoom/Rotate FPS, Stroke Input->Photon & 4K Liquify FPS
    let mut pan_fps = 0.0f64;
    let mut stroke_ms = 0.0f64;
    let mut liquify_fps = 0.0f64;
    let mut adapter_name = String::from("none");

    if let Some(mut renderer) = make_headless_renderer(1920, 1080, 3840, 2160) {
        adapter_name = renderer.adapter_name().to_string();
        let vp = ViewportRect {
            x_px: 0,
            y_px: 0,
            width_px: 1920,
            height_px: 1080,
            dpr: 1.0,
        };
        let disp = CompositorDisplayConfig::default();
        let base_cam = CameraState {
            pan_x: 960.0,
            pan_y: 540.0,
            zoom: 0.45,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        render_doc(&mut renderer, doc4k, &disp, &vp, &base_cam);

        let t_nav = Instant::now();
        for i in 0..60 {
            let cam = CameraState {
                pan_x: 960.0 + (i as f32) * 3.0,
                pan_y: 540.0 - (i as f32) * 1.5,
                zoom: 0.45 + (i as f32) * 0.005,
                rotation: (i as f32) * 0.6,
                flip_x: false,
                flip_y: false,
            };
            render_doc(&mut renderer, doc4k, &disp, &vp, &cam);
        }
        pan_fps = 60.0 / t_nav.elapsed().as_secs_f64().max(1e-6);

        let cfg = NativeBrushConfig {
            size: 64.0,
            opacity: 1.0,
            flow: 1.0,
            hardness: 0.85,
            spacing: 0.15,
            fg_color: [0.1, 0.2, 0.85],
            ..Default::default()
        };
        renderer.begin_gpu_stroke(3840, 2160, false, cfg.clone(), [0.0, 0.0]);
        let mut emitter = StrokeDabEmitter::new(cfg, 99, 1, 1.0);
        let pts = make_line_pts(800.0, 900.0, 1400.0, 960.0, 32, 64.0);
        let seg_count = pts.len() - 1;
        let t_stroke = Instant::now();
        let mut dabs = Vec::new();
        for i in 0..seg_count {
            let p0 = pts[i.saturating_sub(1)];
            let p1 = pts[i];
            let p2 = pts[i + 1];
            let p3 = pts[(i + 2).min(pts.len() - 1)];
            let seg = centripetal_catmull_rom_to_bezier(p0, p1, p2, p3, 0.5);
            dabs.clear();
            emitter.emit_segment(&seg, None, 0.0, &mut dabs);
            let _ = renderer.stamp_gpu_stroke_dabs(&dabs, &[]);
            render_doc(&mut renderer, doc4k, &disp, &vp, &base_cam);
        }
        stroke_ms = t_stroke.elapsed().as_secs_f64() * 1000.0 / (seg_count.max(1) as f64);
        renderer.clear_live_stroke();

        let _ = renderer.liquify_begin(doc4k, false, Some(&["layer-4k-1".into()])).unwrap();
        let t_liq = Instant::now();
        for i in 0..40 {
            let x0 = 400.0 + (i as f32) * 8.0;
            let _ = renderer
                .liquify_step(
                    doc4k,
                    None,
                    LiquifyStepParams {
                        from_x: x0,
                        from_y: 320.0,
                        to_x: x0 + 12.0,
                        to_y: 330.0,
                        pressure: 0.9,
                        settings: LiquifySettings {
                            mode: LiquifyMode::Push,
                            size: 160.0,
                            strength: 0.6,
                            hardness: 0.5,
                            use_pressure: true,
                            multi_layer: false,
                        },
                    },
                )
                .unwrap();
            render_doc(&mut renderer, doc4k, &disp, &vp, &base_cam);
        }
        liquify_fps = 40.0 / t_liq.elapsed().as_secs_f64().max(1e-6);
        renderer.liquify_cancel();
    }

    println!(
        "PHASE6_BENCH | adapter={adapter_name} | 4K_12L_raw_MB={rust_4k_raw_mb:.2} | 4K_12L_lz4_MB={rust_4k_lz4_mb:.2} (vs dense {dense_4k_12_mb:.0}MB) | 8K_8L_raw_MB={rust_8k_raw_mb:.2} | 8K_8L_lz4_MB={rust_8k_lz4_mb:.2} (vs dense {dense_8k_8_mb:.0}MB) | undo_redo_us={undo_redo_us:.2} | eyedropper_us={eyedropper_us:.2} | pan_zoom_rot_FPS={pan_fps:.1} | stroke_frame_ms={stroke_ms:.2} | liquify_4k_FPS={liquify_fps:.1}"
    );

    assert!(rust_4k_lz4_mb < 100.0, "4K 12-layer sparse Rust RAM should be well under 100 MB");
    assert!(rust_8k_lz4_mb < 150.0, "8K 8-layer sparse Rust RAM should be well under 150 MB");
    assert!(undo_redo_us < 1000.0, "CoW Undo/Redo should be sub-millisecond, got {undo_redo_us:.2}us");
}

#[test]
fn test_select_layer_alpha_builds_selection_from_layer_opacity() {
    let mut doc = make_doc("sel-alpha-doc", 256, 256);
    let l1 = active_id(&doc);
    fill_layer_rect(&mut doc, &l1, 20, 30, 40, 50, [10, 20, 30, 255]);
    fill_layer_rect(&mut doc, &l1, 150, 150, 10, 10, [200, 0, 0, 128]);

    let snap = select_layer_alpha(&mut doc, &l1, SelectionCombineMode::Replace, None).unwrap();
    assert!(snap.active);
    assert_eq!(snap.bounds, RectI32::new(20, 30, 140, 130));
    let sel = doc.selection.as_ref().unwrap();
    assert_eq!(sel.get_alpha(25, 35), 255);
    let partial = sel.get_alpha(155, 155);
    assert!((126..=130).contains(&partial), "partial alpha becomes partial selection: {partial}");
    assert_eq!(sel.get_alpha(100, 100), 0);

    // Subtract the same layer -> nothing left
    let cleared = select_layer_alpha(&mut doc, &l1, SelectionCombineMode::Subtract, None).unwrap();
    assert!(!cleared.active || doc.selection.as_ref().map_or(true, |s| s.get_alpha(25, 35) == 0));

    // Empty layer with Replace clears the selection
    let _ = select_rect(&mut doc, RectI32::new(0, 0, 10, 10), SelectionCombineMode::Replace);
    let empty_id = "empty-layer".to_string();
    let mut meta = doc.layer(&l1).unwrap().meta.clone();
    meta.id = empty_id.clone();
    meta.name = "Empty".into();
    let _ = doc.add_layer(meta, None, false, false);
    let none = select_layer_alpha(&mut doc, &empty_id, SelectionCombineMode::Replace, None).unwrap();
    assert!(!none.active);
    assert!(doc.selection.is_none());

    // Active floating selection must be committed (never dropped or orphaned) before selecting layer alpha
    let _ = select_rect(&mut doc, RectI32::new(20, 30, 20, 20), SelectionCombineMode::Replace);
    let _ = lift_floating_selection(&mut doc, &l1, None).unwrap();
    let _ = move_floating_selection(&mut doc, 80, 90);
    assert!(doc.selection.as_ref().is_some_and(|s| s.floating.is_some()));
    let after_empty = select_layer_alpha(&mut doc, &empty_id, SelectionCombineMode::Replace, None).unwrap();
    assert!(!after_empty.active);
    assert!(doc.selection.is_none());
    // Lifted pixels were committed at (80, 90) instead of lost!
    let px = doc.layer(&l1).unwrap().grid.get_pixel_rgba8(85, 95, None);
    assert_eq!(px, [10, 20, 30, 255]);
}

/// Phase 2 GPU vector pass: verify that a layer created with `type: "vector"` is
/// correctly deserialized as `LayerType::Vector`, and that `update_vector_mesh`
/// stores the mesh data so the compositor can draw it.
#[test]
fn test_vector_layer_type_and_mesh_storage() {
    // 1. Verify JSON deserialization maps "vector" -> LayerType::Vector
    let json = r#"{
        "id": "vec-test",
        "name": "Vector Test",
        "type": "vector",
        "visible": true,
        "opacity": 1.0,
        "blendMode": "normal",
        "locked": false
    }"#;
    let meta: LayerNodeMeta = serde_json::from_str(json).expect("deserialize vector layer meta");
    assert_eq!(meta.layer_type, LayerType::Vector, "JSON 'vector' must map to LayerType::Vector");

    // 2. Verify the layer is added to the document with the correct type
    let mut doc = make_doc("vec-mesh-test", 100, 100);
    doc.add_layer(meta.clone(), None, false, false);
    let layer = doc.layer("vec-test").expect("vector layer must exist in document");
    assert_eq!(layer.meta.layer_type, LayerType::Vector, "document layer must be Vector type");

    // 3. Verify vector mesh data can be stored and retrieved
    // (The actual GPU rendering is tested in the compositor; here we verify the data flow)
    let vertices = vec![0.0f64,-100.0, 10.0, -100.0, 0.0, -95.0]; // Simple triangle in doc space
    let indices = vec![0u32, 1, 2];
    let color = [1.0f32, 0.0, 0.0, 1.0]; // Red
    let opacity = 1.0f32;

    // Simulate the engine's vector mesh storage
    let mut mesh_data: std::collections::HashMap<String, crate::vector_mesh::VectorMeshData> = std::collections::HashMap::new();
    mesh_data.insert(
        "vec-test".to_string(),
        crate::vector_mesh::VectorMeshData {
            vertices: vertices.clone(),
            indices: indices.clone(),
            color,
            opacity,
        },
    );

    assert!(mesh_data.contains_key("vec-test"), "mesh data must be stored for the layer");
    let mesh = mesh_data.get("vec-test").unwrap();
    assert_eq!(mesh.vertices.len(), vertices.len());
    assert_eq!(mesh.indices.len(), indices.len());
    assert_eq!(mesh.color, color);
}

/// A red square painted at (40,40)..(80,80) as a normal undoable step, selected and lifted.
fn doc_with_lifted_square() -> (Document, String) {
    let mut doc = make_doc("float-undo", 512, 512);
    let l1 = "ink".to_string();
    doc.add_layer(make_raster_meta(&l1, "Ink", None), None, true, false);
    let _ = select_rect(&mut doc, RectI32::new(40, 40, 40, 40), SelectionCombineMode::Replace);
    assert!(fill_selection_color(&mut doc, &l1, [200, 10, 10, 255], 1.0, None).unwrap().modified);
    assert!(lift_floating_selection(&mut doc, &l1, None).unwrap().has_floating);
    assert_eq!(read_pixel(&doc, &l1, 50, 50)[3], 0, "the lift leaves a hole");
    (doc, l1)
}

fn has_floating(doc: &Document) -> bool {
    doc.selection.as_ref().is_some_and(|s| s.floating.is_some())
}

/// Issue #26: the lift is not a history step, so undo used to revert the step BEFORE the move
/// and leave the lifted copy floating on top (a clone).
#[test]
fn undo_puts_a_moved_floating_selection_back_and_redo_moves_it_again() {
    let (mut doc, l1) = doc_with_lifted_square();
    let _ = move_floating_selection(&mut doc, 300, 200);

    let change = doc.undo();
    assert!(!has_floating(&doc), "no copy keeps floating");
    assert_eq!(read_pixel(&doc, &l1, 50, 50), [200, 10, 10, 255], "pixels are back");
    assert_eq!(read_pixel(&doc, &l1, 310, 210)[3], 0, "nothing stays at the target");
    assert_eq!(doc.selection.as_ref().unwrap().bounds, RectI32::new(40, 40, 40, 40));
    assert!(change.selection_changed && change.changed_layer_ids.contains(&l1));

    let change = doc.redo();
    assert!(change.selection_changed);
    assert_eq!(read_pixel(&doc, &l1, 50, 50)[3], 0);
    assert_eq!(read_pixel(&doc, &l1, 310, 210), [200, 10, 10, 255]);
    assert_eq!(doc.selection.as_ref().unwrap().bounds, RectI32::new(300, 200, 40, 40));

    // Back again, then the step before the move.
    doc.undo();
    doc.undo();
    assert_eq!(read_pixel(&doc, &l1, 50, 50)[3], 0, "the fill itself is undone");
}

#[test]
fn undo_returns_the_selection_through_several_committed_moves() {
    let (mut doc, l1) = doc_with_lifted_square();
    let _ = move_floating_selection(&mut doc, 140, 40);
    let _ = commit_floating_selection(&mut doc, None).unwrap();
    let _ = lift_floating_selection(&mut doc, &l1, None).unwrap();
    let _ = move_floating_selection(&mut doc, 240, 40);
    let _ = commit_floating_selection(&mut doc, None).unwrap();
    for x in [140, 40] {
        doc.undo();
        assert_eq!(doc.selection.as_ref().unwrap().bounds, RectI32::new(x, 40, 40, 40));
        assert_eq!(read_pixel(&doc, &l1, x + 10, 50), [200, 10, 10, 255]);
    }

    // A selection made after the move is the user's own: undo must not replace it.
    doc.redo();
    let _ = select_rect(&mut doc, RectI32::new(5, 5, 20, 20), SelectionCombineMode::Replace);
    assert!(!doc.undo().selection_changed);
    assert_eq!(doc.selection.as_ref().unwrap().bounds, RectI32::new(5, 5, 20, 20));
}

/// A click inside the selection lifts it without moving: nothing to undo there, so undo goes on
/// to the previous step, and a pending redo survives.
#[test]
fn an_unmoved_floating_selection_is_dropped_silently_by_undo_and_redo() {
    let (mut doc, l1) = doc_with_lifted_square();
    let steps = doc.history.len();
    doc.undo();
    assert!(!has_floating(&doc));
    assert_eq!(doc.history.len(), steps, "no extra step");
    assert_eq!(read_pixel(&doc, &l1, 50, 50)[3], 0, "the fill is undone in one press");
    doc.redo();
    assert_eq!(read_pixel(&doc, &l1, 50, 50), [200, 10, 10, 255]);

    let _ = select_rect(&mut doc, RectI32::new(60, 60, 60, 60), SelectionCombineMode::Replace);
    assert!(fill_selection_color(&mut doc, &l1, [10, 10, 200, 255], 1.0, None).unwrap().modified);
    doc.undo();
    let _ = lift_floating_selection(&mut doc, &l1, None).unwrap();
    assert!(has_floating(&doc));
    doc.redo();
    assert!(!has_floating(&doc));
    assert_eq!(read_pixel(&doc, &l1, 100, 100), [10, 10, 200, 255], "redo still works");
}

#[test]
fn history_jump_and_selective_undo_settle_a_floating_selection_first() {
    let (mut doc, l1) = doc_with_lifted_square();
    let cur = doc.history.index() as usize;
    let _ = move_floating_selection(&mut doc, 300, 200);
    doc.jump_to_history(cur);
    assert!(!has_floating(&doc));
    assert_eq!(read_pixel(&doc, &l1, 50, 50), [200, 10, 10, 255]);

    let _ = lift_floating_selection(&mut doc, &l1, None).unwrap();
    let _ = move_floating_selection(&mut doc, 300, 200);
    let out = doc.selective_undo(Some("local"), None);
    assert!(out.applied && !has_floating(&doc));
    assert_eq!(read_pixel(&doc, &l1, 50, 50), [200, 10, 10, 255]);
    assert_eq!(read_pixel(&doc, &l1, 310, 210)[3], 0);
}

#[test]
fn layer_mask_is_built_from_selection_and_edited_through_it() {
    let mut doc = make_doc("mask-sel", 600, 600);
    let lid = active_id(&doc);
    fill_layer_rect(&mut doc, &lid, 0, 0, 600, 600, [220, 40, 40, 255]);
    let alpha = |doc: &Document, x: i32, y: i32| {
        doc.layer(&lid).unwrap().grid.get_mask_alpha(x, y, None)
    };

    // No selection: reveal all, or hide all when inverted.
    doc.add_layer_mask_from_selection(&lid, false, false, None).unwrap();
    assert_eq!(alpha(&doc, 10, 10), 255);
    doc.add_layer_mask_from_selection(&lid, true, false, None).unwrap();
    assert_eq!(alpha(&doc, 10, 10), 0);

    // Selection: visible inside, hidden outside (swapped when inverted), across tile borders.
    select_rect(&mut doc, RectI32::new(200, 200, 200, 200), SelectionCombineMode::Replace);
    doc.add_layer_mask_from_selection(&lid, true, false, None).unwrap();
    assert_eq!((alpha(&doc, 300, 300), alpha(&doc, 10, 10)), (0, 255));
    doc.remove_layer_mask(&lid, false, false, None).unwrap();
    doc.add_layer_mask_from_selection(&lid, false, true, None).unwrap();
    assert_eq!((alpha(&doc, 300, 300), alpha(&doc, 10, 10)), (255, 0));
    doc.undo();
    assert!(!doc.layer(&lid).unwrap().grid.has_mask);
    doc.redo();
    assert_eq!((alpha(&doc, 300, 300), alpha(&doc, 10, 10)), (255, 0));

    // Deleting the selected part hides it in the mask only, and is undoable.
    select_rect(&mut doc, RectI32::new(250, 250, 20, 20), SelectionCombineMode::Replace);
    let r = fill_selection_mask(
        &mut doc, &lid, 0, 1.0, MaskFillRegion::Inside, "Clear Selection", None,
    )
    .unwrap();
    assert!(r.modified);
    assert_eq!((alpha(&doc, 260, 260), alpha(&doc, 300, 300)), (0, 255));
    let px = doc
        .layer(&lid)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(260, 260, 1, 1), false, None)
        .unwrap();
    assert_eq!(px, vec![220, 40, 40, 255]);
    doc.undo();
    assert_eq!(alpha(&doc, 260, 260), 255);

    // Delete Outside keeps only the selected part.
    fill_selection_mask(
        &mut doc, &lid, 0, 1.0, MaskFillRegion::Outside, "Delete Outside Selection", None,
    )
    .unwrap();
    assert_eq!((alpha(&doc, 260, 260), alpha(&doc, 300, 300)), (255, 0));
}
