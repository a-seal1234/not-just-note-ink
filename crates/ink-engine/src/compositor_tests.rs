//! Phase 3 Comprehensive Unit & Headless DX12 `wgpu` Compositor Test Suite.
//!
//! Verifies:
//! - Layer tree construction, clipping chains, pass-through vs isolated folders, `AboveSliceStrategy`
//! - 3-slice baked stack cache invalidation independence across 150 layers
//! - Fritsch-Carlson cubic curves, levels, gradient-map, and color-balance LUTs
//! - Comic frame polygon ear-clipping triangulation & mitered borders
//! - Frustum culling, automatic LOD selection (0..=3), and top-left scissor projection
//! - Headless DX12 GPU pixel readback for ALL 28 blend modes (`0..=27`) against reference formulas
//! - Headless DX12 GPU clipping chains, 8-bit `mask_tiles`, pass-through vs isolated folders,
//!   comic `frame-folder` polygon clipping/fill/border, expression color (`gray`/`monochrome`),
//!   two-tone `layerColor` tint, 1-bit screentones (`circle`/`euclidean`/`line`/`diamond`),
//!   all 4 adjustment layers, layer styles (`stroke`/`dropShadow`/`outerGlow`) + LRU cache hits,
//!   3-slice cache + WYSIWYG live strokes with dirty-rect scissor, onion skins, CMYK soft proof +
//!   out-of-gamut warning, perceptual value check, and chunked (>2048px) GPU document flattening.

use crate::compositor::frame_geometry::{
    build_frame_border_triangles, frames_union_bounds, signed_polygon_area, triangulate_polygon,
};
use crate::compositor::layer_tree::{
    build_layer_tree, flatten_layer_tree_to_units, partition_layer_stack, AboveSliceStrategy,
};
use crate::compositor::lut::{
    build_adjustment_lut_rgba8, build_gradient_map_lut, build_levels_lut,
    build_monotonic_cubic_spline_lut, evaluate_color_balance_pixel, parse_adjustment_data,
};
use crate::compositor::shaders::blend_mode_to_code;
use crate::compositor::stack_cache::{
    calculate_doc_bounds_of_css_rect, calculate_visible_doc_bounds, doc_bounds_to_scissor,
    select_lod_for_zoom, DocBounds,
    LayerStackCacheTracker,
};
use crate::compositor::{
    CmykStandard, CompositorDisplayConfig, FlattenOptions, OnionSkinFrame, SoftProofConfig,
};
use crate::document::types::Point2D;
use crate::document::{
    BlendMode, CanvasColorMode, CanvasDimensions, ComicFrame, Document, ExpressionColor,
    LayerNode, LayerNodeMeta, LayerType, NeighborPageSlot, ToneDensityType, ToneDotShape,
};
use crate::gpu::GpuRenderer;
use crate::stroke::DabInstance;
use crate::tiles::{RectI32, SparseLayerGrid, TileFormat};
use crate::types::{CameraState, CursorConfig, SurfaceTarget, ViewportRect};
use std::collections::HashMap;

// ============================================================================
// Pure Reference Oracle for All 28 Blend Modes
// ============================================================================

fn ref_lum(c: [f32; 3]) -> f32 {
    0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]
}

fn ref_clip_color(mut c: [f32; 3]) -> [f32; 3] {
    let l = ref_lum(c);
    let n = c[0].min(c[1]).min(c[2]);
    let x = c[0].max(c[1]).max(c[2]);
    if n < 0.0 {
        for ch in &mut c {
            *ch = l + ((*ch - l) * l) / (l - n).max(0.0001);
        }
    }
    if x > 1.0 {
        for ch in &mut c {
            *ch = l + ((*ch - l) * (1.0 - l)) / (x - l).max(0.0001);
        }
    }
    [
        c[0].clamp(0.0, 1.0),
        c[1].clamp(0.0, 1.0),
        c[2].clamp(0.0, 1.0),
    ]
}

fn ref_set_lum(c: [f32; 3], l: f32) -> [f32; 3] {
    let d = l - ref_lum(c);
    ref_clip_color([c[0] + d, c[1] + d, c[2] + d])
}

fn ref_sat(c: [f32; 3]) -> f32 {
    c[0].max(c[1]).max(c[2]) - c[0].min(c[1]).min(c[2])
}

fn ref_set_sat(c: [f32; 3], s: f32) -> [f32; 3] {
    let cmin = c[0].min(c[1]).min(c[2]);
    let cmax = c[0].max(c[1]).max(c[2]);
    let delta = cmax - cmin;
    if delta <= 0.0001 {
        return [0.0; 3];
    }
    [
        (c[0] - cmin) * s / delta,
        (c[1] - cmin) * s / delta,
        (c[2] - cmin) * s / delta,
    ]
}

fn ref_blend_channel(b: f32, s: f32, mode: u32) -> f32 {
    match mode {
        1 => b * s,
        2 => b + s - b * s,
        3 => {
            if b < 0.5 {
                2.0 * b * s
            } else {
                1.0 - 2.0 * (1.0 - b) * (1.0 - s)
            }
        }
        4 => b.min(s),
        5 => b.max(s),
        6 => {
            if b <= 0.0 {
                0.0
            } else if s >= 1.0 {
                1.0
            } else {
                (b / (1.0 - s).max(0.0001)).min(1.0)
            }
        }
        7 => {
            if b >= 1.0 {
                1.0
            } else if s <= 0.0 {
                0.0
            } else {
                1.0 - ((1.0 - b) / s.max(0.0001)).min(1.0)
            }
        }
        8 => {
            if s < 0.5 {
                2.0 * b * s
            } else {
                1.0 - 2.0 * (1.0 - b) * (1.0 - s)
            }
        }
        9 => {
            let d = if b <= 0.25 {
                ((16.0 * b - 12.0) * b + 4.0) * b
            } else {
                b.max(0.0).sqrt()
            };
            if s <= 0.5 {
                b - (1.0 - 2.0 * s) * b * (1.0 - b)
            } else {
                b + (2.0 * s - 1.0) * (d - b)
            }
        }
        10 => (b - s).abs(),
        11 => b + s - 2.0 * b * s,
        13 => (b + s - 1.0).max(0.0),
        14 => (b + s).min(1.0),
        15 => {
            if s >= 1.0 {
                1.0
            } else {
                (b / (1.0 - s).max(0.0001)).min(1.0)
            }
        }
        16 => {
            if s <= 0.0001 {
                1.0
            } else {
                (b / s).clamp(0.0, 1.0)
            }
        }
        17 => {
            if s <= 0.5 {
                let s2 = 2.0 * s;
                if s2 <= 0.0 {
                    0.0
                } else if b >= 1.0 {
                    1.0
                } else {
                    1.0 - ((1.0 - b) / s2.max(0.0001)).min(1.0)
                }
            } else {
                let s2 = 2.0 * (s - 0.5);
                if s2 >= 1.0 {
                    1.0
                } else if b <= 0.0 {
                    0.0
                } else {
                    (b / (1.0 - s2).max(0.0001)).min(1.0)
                }
            }
        }
        18 => (b + 2.0 * s - 1.0).clamp(0.0, 1.0),
        19 => {
            if s <= 0.5 {
                b.min(2.0 * s)
            } else {
                b.max(2.0 * (s - 0.5))
            }
        }
        20 => {
            if b + s >= 1.0 {
                1.0
            } else {
                0.0
            }
        }
        21 => (b - s).max(0.0),
        _ => s,
    }
}

fn ref_evaluate_blend_mode(cb: [f32; 3], cs: [f32; 3], mode: BlendMode) -> [f32; 3] {
    let code = blend_mode_to_code(mode);
    match code {
        0 | 12 => cs,
        22 => {
            if ref_lum(cs) < ref_lum(cb) {
                cs
            } else {
                cb
            }
        }
        23 => {
            if ref_lum(cs) > ref_lum(cb) {
                cs
            } else {
                cb
            }
        }
        24 => ref_set_lum(ref_set_sat(cs, ref_sat(cb)), ref_lum(cb)),
        25 => ref_set_lum(ref_set_sat(cb, ref_sat(cs)), ref_lum(cb)),
        26 => ref_set_lum(cs, ref_lum(cb)),
        27 => ref_set_lum(cb, ref_lum(cs)),
        _ => [
            ref_blend_channel(cb[0], cs[0], code),
            ref_blend_channel(cb[1], cs[1], code),
            ref_blend_channel(cb[2], cs[2], code),
        ],
    }
}

fn fill_layer_rect(doc: &mut Document, layer_id: &str, rect: RectI32, rgba: [u8; 4]) {
    let mut buf = vec![0u8; (rect.width * rect.height * 4) as usize];
    for px in buf.as_chunks_mut::<4>().0 {
        *px = rgba;
    }
    doc.ingest_dirty_rect(
        layer_id,
        rect,
        &buf,
        false,
        false,
        "test",
        "fill",
        None,
        None,
        None,
    )
    .expect("ingest_dirty_rect failed");
}

fn make_empty_doc(id: &str, w: u32, h: u32) -> Document {
    let mut doc = Document::new_blank(
        id,
        "Test Doc",
        CanvasDimensions {
            width: w,
            height: h,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#00000000",
        60.0,
        20,
    );
    doc.layers.clear();
    doc.active_layer_id = None;
    doc
}

fn try_headless_renderer(w: u32, h: u32) -> Option<GpuRenderer> {
    match GpuRenderer::new_with_vram(
        SurfaceTarget::Headless {
            width: w,
            height: h,
        },
        w,
        h,
        64 * 1024 * 1024,
    ) {
        Ok(r) => Some(r),
        Err(e) => {
            eprintln!("Skipping DX12 GPU test (no adapter available): {e}");
            None
        }
    }
}

fn pixel_at(rgba: &[u8], w: u32, x: u32, y: u32) -> [u8; 4] {
    let o = ((y * w + x) * 4) as usize;
    [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]]
}

// ============================================================================
// Pure Unit Tests (Layer Tree, 3-Slice Stack Cache, LUTs, Geometry, Bounds)
// ============================================================================

#[test]
fn test_layer_tree_clipping_chains_folders_and_above_strategies() {
    let make_layer = |id: &str, ltype: LayerType, blend: BlendMode, clipped: bool, parent: Option<&str>| {
        let mut meta = match ltype {
            LayerType::Folder => LayerNodeMeta::new_folder(id, id),
            _ => LayerNodeMeta::new_raster(id, id),
        };
        meta.layer_type = ltype;
        meta.blend_mode = blend;
        meta.clipped = Some(clipped);
        meta.parent_id = parent.map(String::from);
        LayerNode {
            meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        }
    };

    // Stack (top-to-bottom):
    // top-normal (Normal)
    // mid-mul (Multiply)
    // pt-folder (PassThrough, opacity 1.0 -> true pass-through, flattens children!)
    //   clip-child (clipped -> active-base)
    //   active-base (Normal)
    // iso-folder (Multiply)
    //   iso-child
    // bg (Normal)
    let pt_folder = make_layer("pt-folder", LayerType::Folder, BlendMode::PassThrough, false, None);
    let layers = vec![
        make_layer("top-normal", LayerType::Raster, BlendMode::Normal, false, None),
        make_layer("mid-mul", LayerType::Raster, BlendMode::Multiply, false, None),
        pt_folder,
        make_layer("clip-child", LayerType::Raster, BlendMode::Screen, true, Some("pt-folder")),
        make_layer("active-base", LayerType::Raster, BlendMode::Normal, false, Some("pt-folder")),
        make_layer("iso-folder", LayerType::Folder, BlendMode::Multiply, false, None),
        make_layer("iso-child", LayerType::Raster, BlendMode::Normal, false, Some("iso-folder")),
        make_layer("bg", LayerType::Raster, BlendMode::Normal, false, None),
    ];

    let overrides = HashMap::new();
    let tree = build_layer_tree(&layers);
    let units = flatten_layer_tree_to_units(&tree, &layers, &overrides, 1.0);
    // Bottom-to-top units: bg, iso-folder, (active-base + clip-child), mid-mul, top-normal
    assert_eq!(units.len(), 5);
    assert_eq!(layers[units[2].group.base_node.layer_index].meta.id, "active-base");
    assert_eq!(units[2].group.clipped_nodes.len(), 1);
    assert!((units[2].inherited_opacity - 1.0).abs() < 1e-5);

    // Translucent PassThrough folder (opacity < 1.0) MUST isolate as a single unit so overlapping
    // children do not bleed through each other, and it remains associative for AboveCache!
    let mut translucent_pt = make_layer(
        "pt-translucent",
        LayerType::Folder,
        BlendMode::PassThrough,
        false,
        None,
    );
    translucent_pt.meta.opacity = 0.5;
    let pt_iso_layers = vec![
        translucent_pt,
        make_layer("pt-child-a", LayerType::Raster, BlendMode::Normal, false, Some("pt-translucent")),
        make_layer("pt-child-b", LayerType::Raster, BlendMode::Multiply, false, Some("pt-translucent")),
        make_layer("below", LayerType::Raster, BlendMode::Normal, false, None),
    ];
    let pt_iso_tree = build_layer_tree(&pt_iso_layers);
    let pt_iso_units = flatten_layer_tree_to_units(&pt_iso_tree, &pt_iso_layers, &overrides, 1.0);
    assert_eq!(pt_iso_units.len(), 2);
    assert_eq!(
        pt_iso_layers[pt_iso_units[1].group.base_node.layer_index].meta.id,
        "pt-translucent"
    );
    let pt_part = partition_layer_stack(&pt_iso_layers, &overrides, Some("below"));
    assert_eq!(pt_part.above_strategy, AboveSliceStrategy::BakedNormal);

    // Partition around active-base -> above has [mid-mul (non-assoc), top-normal (assoc)] => Mixed!
    let part = partition_layer_stack(&layers, &overrides, Some("active-base"));
    assert_eq!(part.below_units.len(), 2);
    assert!(part.active_unit.is_some());
    assert_eq!(part.above_strategy, AboveSliceStrategy::Mixed);
    assert_eq!(part.above_dynamic_units.len(), 1);
    assert_eq!(part.above_cached_units.len(), 1);

    // Partition around mid-mul -> above has only [top-normal] => BakedNormal!
    let part2 = partition_layer_stack(&layers, &overrides, Some("mid-mul"));
    assert_eq!(part2.above_strategy, AboveSliceStrategy::BakedNormal);
    assert!(part2.above_dynamic_units.is_empty());
    assert_eq!(part2.above_cached_units.len(), 1);

    // Partition around top-normal -> Empty above!
    let part3 = partition_layer_stack(&layers, &overrides, Some("top-normal"));
    assert_eq!(part3.above_strategy, AboveSliceStrategy::Empty);

    // Single Multiply unit above active => BakedSingleBlend!
    let single_mul = vec![
        make_layer("mul-top", LayerType::Raster, BlendMode::Multiply, false, None),
        make_layer("base", LayerType::Raster, BlendMode::Normal, false, None),
    ];
    let part4 = partition_layer_stack(&single_mul, &overrides, Some("base"));
    assert_eq!(part4.above_strategy, AboveSliceStrategy::BakedSingleBlend);
    assert_eq!(part4.above_cache_blend_mode, BlendMode::Multiply);

    // Multiply folder WITH a clipped sibling must NOT use BakedSingleBlend (clipped child needs separate mask)!
    let clipped_mul_folder = vec![
        make_layer("clip-over-folder", LayerType::Raster, BlendMode::Normal, true, None),
        make_layer("mul-folder", LayerType::Folder, BlendMode::Multiply, false, None),
        make_layer("mf-child", LayerType::Raster, BlendMode::Normal, false, Some("mul-folder")),
        make_layer("base", LayerType::Raster, BlendMode::Normal, false, None),
    ];
    let part5 = partition_layer_stack(&clipped_mul_folder, &overrides, Some("base"));
    assert_eq!(part5.above_strategy, AboveSliceStrategy::Mixed);
    assert_eq!(part5.above_dynamic_units.len(), 1);
    assert!(part5.above_cached_units.is_empty());
}

#[test]
fn test_stack_cache_150_layer_3slice_invalidation_independence() {
    let mut doc = make_empty_doc("doc-150", 1920, 1080);
    for i in 0..150usize {
        let meta = LayerNodeMeta::new_raster(format!("layer-{i}"), format!("Layer {i}"));
        doc.layers.push(LayerNode {
            meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
    }
    doc.active_layer_id = Some("layer-87".to_string());

    let mut tracker = LayerStackCacheTracker::new();
    let mut display = CompositorDisplayConfig::default();
    let cam = CameraState::default();

    let e1 = tracker.evaluate(&doc, &display, 1280, 720, 1.0, &cam);
    assert!(e1.below_dirty);
    assert!(e1.above_dirty);
    tracker.commit(
        e1.below_signature,
        e1.above_signature,
        !e1.partition.above_cached_units.is_empty(),
    );

    // Painting on active layer #87 -> NEITHER below NOR above is dirty!
    doc.layer_mut("layer-87").unwrap().grid.layer_version += 1;
    let e2 = tracker.evaluate(&doc, &display, 1280, 720, 1.0, &cam);
    assert!(!e2.below_dirty, "editing active layer must NOT invalidate below_active_cache");
    assert!(!e2.above_dirty, "editing active layer must NOT invalidate above_active_cache");

    // Editing a layer strictly below active (index 120 in top-to-bottom array) -> ONLY below_dirty!
    doc.layer_mut("layer-120").unwrap().grid.layer_version += 1;
    let e3 = tracker.evaluate(&doc, &display, 1280, 720, 1.0, &cam);
    assert!(e3.below_dirty);
    assert!(!e3.above_dirty);
    tracker.commit(e3.below_signature, e3.above_signature, true);

    // Editing a layer strictly above active (index 20 in top-to-bottom array) -> ONLY above_dirty!
    doc.layer_mut("layer-20").unwrap().grid.layer_version += 1;
    let e4 = tracker.evaluate(&doc, &display, 1280, 720, 1.0, &cam);
    assert!(!e4.below_dirty);
    assert!(e4.above_dirty);
    tracker.commit(e4.below_signature, e4.above_signature, true);

    // Enabling an onion skin frame -> ONLY below_dirty!
    display.onion_skin_frames.push(OnionSkinFrame {
        layer_id: "layer-100".to_string(),
        tint: [0.0, 0.7, 1.0],
        opacity: 0.35,
    });
    let e5 = tracker.evaluate(&doc, &display, 1280, 720, 1.0, &cam);
    assert!(e5.below_dirty);
    assert!(!e5.above_dirty);
}

#[test]
fn test_adjustment_luts_and_color_balance_accuracy() {
    // 1. Fritsch-Carlson monotonic cubic spline (invert + identity)
    let id_lut = build_monotonic_cubic_spline_lut(&[(0.0, 0.0), (128.0, 128.0), (255.0, 255.0)]);
    assert_eq!(id_lut[0], 0);
    assert_eq!(id_lut[128], 128);
    assert_eq!(id_lut[255], 255);

    let inv_lut = build_monotonic_cubic_spline_lut(&[(0.0, 255.0), (255.0, 0.0)]);
    assert_eq!(inv_lut[0], 255);
    assert_eq!(inv_lut[255], 0);
    assert!((inv_lut[100] as i32 - 155).abs() <= 1);

    // 2. Levels LUT
    let lv = build_levels_lut(50.0, 200.0, 1.0, 0.0, 255.0);
    assert_eq!(lv[40], 0);
    assert_eq!(lv[210], 255);
    assert!((lv[125] as i32 - 128).abs() <= 2);

    // 3. Gradient Map LUT (linear + smooth)
    let gm = build_gradient_map_lut(&[(0.0, [0, 0, 255]), (1.0, [255, 255, 0])], true);
    assert_eq!(&gm[0..4], &[0, 0, 255, 255]);
    assert_eq!(&gm[255 * 4..256 * 4], &[255, 255, 0, 255]);

    // 4. Color Balance preserveLuminosity
    let orig = [120u8, 120, 120];
    let shifted = evaluate_color_balance_pixel(
        orig[0],
        orig[1],
        orig[2],
        [0.0, 0.0, 0.0],
        [60.0, 0.0, -60.0],
        [0.0, 0.0, 0.0],
        true,
    );
    assert!(shifted[0] > shifted[2] + 40);
    let lum_before = 0.299 * orig[0] as f32 + 0.587 * orig[1] as f32 + 0.114 * orig[2] as f32;
    let lum_after = 0.299 * shifted[0] as f32 + 0.587 * shifted[1] as f32 + 0.114 * shifted[2] as f32;
    assert!((lum_before - lum_after).abs() < 2.5);

    // 5. JSON parser round-trip
    let parsed = parse_adjustment_data(&serde_json::json!({
        "type": "curves",
        "curves": { "rgb": [[0, 255], [255, 0]] }
    }))
    .expect("curves parse failed");
    let (mode, bytes) = build_adjustment_lut_rgba8(&parsed);
    assert_eq!(mode, 0);
    assert_eq!(bytes.len(), 256 * 4);
    assert_eq!(bytes[0], 255);
}

#[test]
fn test_frame_geometry_and_frustum_scissor_math() {
    let quad = vec![
        Point2D { x: 10.0, y: 10.0 },
        Point2D { x: 110.0, y: 10.0 },
        Point2D { x: 110.0, y: 110.0 },
        Point2D { x: 10.0, y: 110.0 },
    ];
    assert!((signed_polygon_area(&quad) - 10_000.0).abs() < 1e-3);
    let tris = triangulate_polygon(&quad);
    assert_eq!(tris.len(), 6); // 2 triangles = 6 vertices
    let border = build_frame_border_triangles(&quad, 4.0, 4.0);
    assert_eq!(border.len(), 4 * 6); // 4 edges * 2 triangles * 3 verts

    let frame = ComicFrame {
        id: "f1".into(),
        layer_id: "ff1".into(),
        polygon: quad,
        border_width: 4.0,
        gutter_vertical: 10.0,
        gutter_horizontal: 10.0,
        clip_children: true,
        fill_background: Some(true),
        fill_color: Some("#ffffff".into()),
        stroke_color: Some("#000000".into()),
    };
    let bounds = frames_union_bounds(&[frame]).unwrap();
    // pad = border_width.ceil() + 4.0 = 4 + 4 = 8 => [10 - 8, 110 + 8] = [2, 118]
    assert_eq!(bounds.min_x, 2);
    assert_eq!(bounds.max_x, 118);

    assert_eq!(select_lod_for_zoom(0.02), 5);
    assert_eq!(select_lod_for_zoom(0.05), 4);
    assert_eq!(select_lod_for_zoom(0.08), 3);
    assert_eq!(select_lod_for_zoom(0.20), 2);
    assert_eq!(select_lod_for_zoom(0.45), 1);
    assert_eq!(select_lod_for_zoom(1.00), 0);

    let cam = CameraState {
        pan_x: 500.0,
        pan_y: 400.0,
        zoom: 1.0,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    };
    let vis = calculate_visible_doc_bounds(1000.0, 800.0, &cam, 1000, 800);
    assert_eq!(vis, DocBounds { min_x: 0, min_y: 0, max_x: 1000, max_y: 800 });

    let sc = doc_bounds_to_scissor(
        DocBounds { min_x: 100, min_y: 50, max_x: 300, max_y: 250 },
        &cam,
        1000,
        800,
        1000,
        800,
        1.0,
        0,
    )
    .unwrap();
    // Top-left origin for wgpu!
    assert_eq!((sc.x, sc.y, sc.width, sc.height), (100, 50, 200, 200));

    // A dirty scissor maps back to a document box that covers the original doc rect (used to
    // cull live-stroke tile instances), under zoom, rotation, flip and dpr.
    for (rotation, flip_x, flip_y, zoom, dpr) in [
        (0.0f32, false, false, 0.25f32, 1.0f32),
        (37.0, false, false, 0.5, 1.5),
        (90.0, true, false, 2.0, 1.25),
        (-160.0, false, true, 0.07, 2.0),
    ] {
        let cam = CameraState {
            pan_x: 600.0,
            pan_y: 340.0,
            zoom,
            rotation,
            flip_x,
            flip_y,
        };
        let doc_rect = DocBounds { min_x: 9900, min_y: 9950, max_x: 10156, max_y: 10078 };
        let sc = doc_bounds_to_scissor(doc_rect, &cam, 20000, 20000, 2560, 1440, dpr, 0)
            .expect("rect on screen");
        let back = calculate_doc_bounds_of_css_rect(
            [
                sc.x as f32 / dpr,
                sc.y as f32 / dpr,
                (sc.x + sc.width) as f32 / dpr,
                (sc.y + sc.height) as f32 / dpr,
            ],
            &cam,
            20000,
            20000,
        );
        let slack = (2.0 / zoom).ceil() as i32 + 2;
        assert!(
            back.min_x <= doc_rect.min_x + slack
                && back.min_y <= doc_rect.min_y + slack
                && back.max_x >= doc_rect.max_x - slack
                && back.max_y >= doc_rect.max_y - slack,
            "rot={rotation} flip=({flip_x},{flip_y}) zoom={zoom}: {back:?} must cover {doc_rect:?}"
        );
        // ...and stays local: far smaller than the 20K canvas.
        let w = back.max_x - back.min_x;
        let h = back.max_y - back.min_y;
        assert!(w < 4000 && h < 4000, "scissor box must stay local, got {w}x{h}");
    }
}

// ============================================================================
// Headless DX12 `wgpu` GPU Pixel-Readback Tests
// ============================================================================

#[test]
fn test_gpu_all_28_blend_modes_pixel_accurate() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(64, 64) else {
        return;
    };

    let all_modes = [
        BlendMode::Normal,
        BlendMode::Multiply,
        BlendMode::Screen,
        BlendMode::Overlay,
        BlendMode::Darken,
        BlendMode::Lighten,
        BlendMode::ColorDodge,
        BlendMode::ColorBurn,
        BlendMode::HardLight,
        BlendMode::SoftLight,
        BlendMode::Difference,
        BlendMode::Exclusion,
        BlendMode::PassThrough,
        BlendMode::LinearBurn,
        BlendMode::AddGlow,
        BlendMode::ColorDodgeGlow,
        BlendMode::Divide,
        BlendMode::VividLight,
        BlendMode::LinearLight,
        BlendMode::PinLight,
        BlendMode::HardMix,
        BlendMode::Subtract,
        BlendMode::DarkerColor,
        BlendMode::LighterColor,
        BlendMode::Hue,
        BlendMode::Saturation,
        BlendMode::Color,
        BlendMode::Luminosity,
    ];
    assert_eq!(all_modes.len(), 28);

    // Two distinct (backdrop, source) pairs exercising both dark (<0.5) and bright (>0.5) branches
    // (avoiding exact cb + cs == 255 knife-edge discontinuity of HardMix under f16 precision)
    let pairs: [([u8; 4], [u8; 4]); 2] = [
        ([90, 166, 204, 255], [178, 102, 56, 255]),
        ([191, 64, 115, 255], [60, 180, 220, 255]),
    ];

    for (pair_idx, &(cb_u8, cs_u8)) in pairs.iter().enumerate() {
        let cb = [
            cb_u8[0] as f32 / 255.0,
            cb_u8[1] as f32 / 255.0,
            cb_u8[2] as f32 / 255.0,
        ];
        let cs = [
            cs_u8[0] as f32 / 255.0,
            cs_u8[1] as f32 / 255.0,
            cs_u8[2] as f32 / 255.0,
        ];

        for &mode in &all_modes {
            let mut doc = make_empty_doc(&format!("doc-bm-{pair_idx}-{mode:?}"), 32, 32);
            let mut top_meta = LayerNodeMeta::new_raster("top", "Top");
            top_meta.blend_mode = mode;
            let bot_meta = LayerNodeMeta::new_raster("bot", "Bottom");
            doc.layers.push(LayerNode {
                meta: top_meta,
                grid: SparseLayerGrid::new(TileFormat::Color32Bit),
            });
            doc.layers.push(LayerNode {
                meta: bot_meta,
                grid: SparseLayerGrid::new(TileFormat::Color32Bit),
            });
            fill_layer_rect(&mut doc, "bot", RectI32::new(0, 0, 32, 32), cb_u8);
            fill_layer_rect(&mut doc, "top", RectI32::new(0, 0, 32, 32), cs_u8);

            let (w, h, rgba) = renderer
                .render_document_flattened(&doc, None, &FlattenOptions::default())
                .expect("GPU flatten failed");
            assert_eq!((w, h), (32, 32));
            let px = pixel_at(&rgba, w, 16, 16);
            assert_eq!(px[3], 255, "mode {mode:?} alpha");

            let expected = ref_evaluate_blend_mode(cb, cs, mode);
            for ch in 0..3 {
                let exp_u8 = (expected[ch].clamp(0.0, 1.0) * 255.0).round() as i32;
                let got_u8 = px[ch] as i32;
                assert!(
                    (got_u8 - exp_u8).abs() <= 3,
                    "BlendMode {mode:?} pair {pair_idx} ch {ch}: got {got_u8}, expected {exp_u8} (got={px:?}, cb={cb_u8:?}, cs={cs_u8:?})"
                );
            }
        }
    }
}

#[test]
fn test_gpu_clipping_chain_and_layer_masks() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(128, 128) else {
        return;
    };

    let mut doc = make_empty_doc("doc-clip-mask", 128, 128);
    let mut clipped_meta = LayerNodeMeta::new_raster("clipped", "Clipped");
    clipped_meta.clipped = Some(true);
    let base_meta = LayerNodeMeta::new_raster("base", "Base");
    doc.layers.push(LayerNode {
        meta: clipped_meta,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    doc.layers.push(LayerNode {
        meta: base_meta,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });

    // Base red square [32..96, 32..96]; clipped green covers full 128×128
    fill_layer_rect(&mut doc, "base", RectI32::new(32, 32, 64, 64), [255, 0, 0, 255]);
    fill_layer_rect(&mut doc, "clipped", RectI32::new(0, 0, 128, 128), [0, 255, 0, 255]);

    let (w, _, rgba) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();
    // Inside base silhouette -> solid green
    assert_eq!(pixel_at(&rgba, w, 64, 64), [0, 255, 0, 255]);
    // Outside base silhouette -> completely transparent (clipped!)
    assert_eq!(pixel_at(&rgba, w, 10, 10)[3], 0);

    // Add 8-bit non-destructive layer mask on `base`: hide right half [64..128]
    doc.add_layer_mask("base", 255, false).unwrap();
    let hide_mask = vec![0u8; 64 * 128];
    doc.ingest_dirty_rect(
        "base",
        RectI32::new(64, 0, 64, 128),
        &hide_mask,
        true,
        false,
        "test",
        "mask",
        None,
        None,
        None,
    )
    .unwrap();

    let (w, _, rgba2) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();
    // Left half of square (48, 64) still visible & green!
    assert_eq!(pixel_at(&rgba2, w, 48, 64), [0, 255, 0, 255]);
    // Right half of square (80, 64) masked out -> transparent!
    assert_eq!(pixel_at(&rgba2, w, 80, 64)[3], 0);

    // Disable mask -> right half reappears cleanly!
    doc.layer_mut("base").unwrap().meta.mask_enabled = Some(false);
    let (w, _, rgba3) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();
    assert_eq!(pixel_at(&rgba3, w, 80, 64), [0, 255, 0, 255]);
}

#[test]
fn test_gpu_passthrough_vs_isolated_folders() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(64, 64) else {
        return;
    };

    let build_folder_doc = |folder_blend: BlendMode| -> Document {
        let mut doc = make_empty_doc(&format!("doc-folder-{folder_blend:?}"), 64, 64);
        let mut folder = LayerNodeMeta::new_folder("folder", "Group");
        folder.blend_mode = folder_blend;
        let mut child = LayerNodeMeta::new_raster("child", "Child Mul");
        child.parent_id = Some("folder".to_string());
        child.blend_mode = BlendMode::Multiply;
        let bg = LayerNodeMeta::new_raster("bg", "Backdrop");

        doc.layers.push(LayerNode {
            meta: folder,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.layers.push(LayerNode {
            meta: child,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.layers.push(LayerNode {
            meta: bg,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });

        fill_layer_rect(&mut doc, "bg", RectI32::new(0, 0, 64, 64), [200, 100, 100, 255]);
        fill_layer_rect(&mut doc, "child", RectI32::new(0, 0, 64, 64), [100, 200, 100, 255]);
        doc
    };

    // PassThrough: child multiplies directly against bg -> R = 200*100/255 ≈ 78, G = 100*200/255 ≈ 78
    let pt_doc = build_folder_doc(BlendMode::PassThrough);
    let (w, _, pt_rgba) = renderer
        .render_document_flattened(&pt_doc, None, &FlattenOptions::default())
        .unwrap();
    let pt_px = pixel_at(&pt_rgba, w, 32, 32);
    assert!((pt_px[0] as i32 - 78).abs() <= 3 && (pt_px[1] as i32 - 78).abs() <= 3, "PassThrough got {pt_px:?}");

    // Isolated Normal folder: child multiplies onto transparent folder interior -> pure child color [100, 200, 100],
    // then folder composites Normal over bg -> [100, 200, 100]!
    let iso_doc = build_folder_doc(BlendMode::Normal);
    let (w, _, iso_rgba) = renderer
        .render_document_flattened(&iso_doc, None, &FlattenOptions::default())
        .unwrap();
    let iso_px = pixel_at(&iso_rgba, w, 32, 32);
    assert!(
        (iso_px[0] as i32 - 100).abs() <= 3 && (iso_px[1] as i32 - 200).abs() <= 3,
        "Isolated folder got {iso_px:?}"
    );
}

#[test]
fn test_gpu_comic_frame_folder_clipping_fill_and_border() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(160, 160) else {
        return;
    };

    let mut doc = make_empty_doc("doc-comic-frame", 160, 160);
    let mut ff_meta = LayerNodeMeta::new_folder("ff-1", "Manga Panel");
    ff_meta.layer_type = LayerType::FrameFolder;
    ff_meta.blend_mode = BlendMode::Normal;
    ff_meta.comic_frames = Some(vec![ComicFrame {
        id: "frame-1".into(),
        layer_id: "ff-1".into(),
        polygon: vec![
            Point2D { x: 40.0, y: 40.0 },
            Point2D { x: 120.0, y: 40.0 },
            Point2D { x: 120.0, y: 120.0 },
            Point2D { x: 40.0, y: 120.0 },
        ],
        border_width: 6.0,
        gutter_vertical: 10.0,
        gutter_horizontal: 10.0,
        clip_children: true,
        fill_background: Some(true),
        fill_color: Some("#ffffff".into()),
        stroke_color: Some("#000000".into()),
    }]);

    let mut art_meta = LayerNodeMeta::new_raster("art", "Panel Art");
    art_meta.parent_id = Some("ff-1".into());

    doc.layers.push(LayerNode {
        meta: ff_meta,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    doc.layers.push(LayerNode {
        meta: art_meta,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });

    // Paint bright blue across the ENTIRE canvas inside the frame folder
    fill_layer_rect(&mut doc, "art", RectI32::new(0, 0, 160, 160), [0, 128, 255, 255]);

    let (w, _, rgba) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();

    // Outside panel polygon -> clipped completely to transparent!
    assert_eq!(pixel_at(&rgba, w, 10, 10)[3], 0);
    // Inside panel interior -> blue child artwork!
    assert_eq!(pixel_at(&rgba, w, 80, 80), [0, 128, 255, 255]);
    // Right on panel border edge (40, 80) -> crisp black mitered border drawn ON TOP of child!
    let border_px = pixel_at(&rgba, w, 40, 80);
    assert!(
        border_px[0] < 15 && border_px[1] < 15 && border_px[2] < 15 && border_px[3] > 240,
        "Expected black comic frame border, got {border_px:?}"
    );
}

#[test]
fn test_gpu_thin_frame_border_stays_visible_when_zoomed_out() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(200, 200) else {
        return;
    };

    // A 4 px border at zoom 0.1 is 0.4 screen px wide and centered on pixel boundaries,
    // where it covers no pixel center at all.
    let mut doc = make_empty_doc("doc-thin-frame", 2000, 2000);
    let mut ff_meta = LayerNodeMeta::new_folder("ff-1", "Panel");
    ff_meta.layer_type = LayerType::FrameFolder;
    ff_meta.blend_mode = BlendMode::Normal;
    ff_meta.comic_frames = Some(vec![ComicFrame {
        id: "frame-1".into(),
        layer_id: "ff-1".into(),
        polygon: vec![
            Point2D { x: 500.0, y: 500.0 },
            Point2D { x: 1500.0, y: 500.0 },
            Point2D { x: 1500.0, y: 1500.0 },
            Point2D { x: 500.0, y: 1500.0 },
        ],
        border_width: 4.0,
        gutter_vertical: 10.0,
        gutter_horizontal: 10.0,
        clip_children: true,
        fill_background: Some(false),
        fill_color: None,
        stroke_color: Some("#000000".into()),
    }]);
    let bg = LayerNodeMeta::new_raster("bg", "Paper");
    for meta in [ff_meta, bg] {
        doc.layers.push(LayerNode {
            meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
    }
    fill_layer_rect(&mut doc, "bg", RectI32::new(0, 0, 2000, 2000), [255, 255, 255, 255]);

    let vp = ViewportRect { x_px: 0, y_px: 0, width_px: 200, height_px: 200, dpr: 1.0 };
    let cam = CameraState { pan_x: 100.0, pan_y: 100.0, zoom: 0.1, ..Default::default() };
    let display = CompositorDisplayConfig { show_checkerboard: false, ..Default::default() };
    renderer.render_document_frame(&doc, None, &display, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
    let (w, _, rgba) = renderer.readback_headless_rgba8().unwrap();

    let darkest = |pts: [(u32, u32); 4]| {
        pts.iter().map(|&(x, y)| pixel_at(&rgba, w, x, y)[0]).min().unwrap()
    };
    for (edge, pts) in [
        ("left", [48, 49, 50, 51].map(|x| (x, 100))),
        ("right", [148, 149, 150, 151].map(|x| (x, 100))),
        ("top", [48, 49, 50, 51].map(|y| (100, y))),
        ("bottom", [148, 149, 150, 151].map(|y| (100, y))),
    ] {
        let v = darkest(pts);
        assert!((60..230).contains(&v), "{edge} edge must be partly dark, got {v}");
    }
    assert_eq!(pixel_at(&rgba, w, 100, 100), [255, 255, 255, 255]);
}

#[test]
fn test_canvas_has_no_border_and_drop_shadow_is_opt_in() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(200, 200) else {
        return;
    };
    let doc = make_empty_doc("doc-canvas-shadow", 100, 100);
    let vp = ViewportRect { x_px: 0, y_px: 0, width_px: 200, height_px: 200, dpr: 1.0 };
    let cam = CameraState { pan_x: 100.0, pan_y: 100.0, zoom: 1.0, ..Default::default() };
    let mut sample = |show_canvas_shadow: Option<bool>, y: u32| {
        let mut display = CompositorDisplayConfig { matte_color: [0.8, 0.8, 0.8, 1.0], ..Default::default() };
        if let Some(show) = show_canvas_shadow {
            display.show_canvas_shadow = show;
        }
        renderer.render_document_frame(&doc, None, &display, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
        let (w, _, rgba) = renderer.readback_headless_rgba8().unwrap();
        pixel_at(&rgba, w, 100, y)
    };

    assert_eq!(sample(None, 158), [204, 204, 204, 255], "plain matte by default");
    // Rows 49 and 150 touch the canvas edge
    for y in [49, 150] {
        assert_eq!(sample(None, y), [204, 204, 204, 255], "no border line at row {y}");
    }
    let shaded = sample(Some(true), 158);
    assert!(shaded[0] < 150, "shadow must darken the matte, got {shaded:?}");
    assert_eq!(sample(Some(false), 158), [204, 204, 204, 255], "turning it off restores the matte");
}

#[test]
fn test_gpu_expression_color_tint_and_screentones() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(128, 128) else {
        return;
    };

    // 1. Expression Color Gray + Monochrome + expressWhite toggle + Layer Color Tint
    let mut doc = make_empty_doc("doc-expr", 64, 64);
    let mut meta = LayerNodeMeta::new_raster("l1", "Expr");
    meta.expression_color = Some(ExpressionColor::Gray);
    doc.layers.push(LayerNode {
        meta,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    fill_layer_rect(&mut doc, "l1", RectI32::new(0, 0, 32, 64), [255, 0, 0, 255]); // lum ~ 0.299
    fill_layer_rect(&mut doc, "l1", RectI32::new(32, 0, 32, 64), [240, 240, 240, 255]);

    let (w, _, gray_rgba) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();
    let g_left = pixel_at(&gray_rgba, w, 16, 32);
    assert_eq!(g_left[0], g_left[1]);
    assert_eq!(g_left[1], g_left[2]);
    assert!((g_left[0] as i32 - 76).abs() <= 3, "Gray red got {g_left:?}");

    // Monochrome threshold 128: left (<0.5) -> black, right (>0.5) -> white
    {
        let m = &mut doc.layer_mut("l1").unwrap().meta;
        m.expression_color = Some(ExpressionColor::Monochrome);
        m.mono_threshold = Some(128);
        m.mono_express_black = Some(true);
        m.mono_express_white = Some(true);
    }
    let (w, _, mono_rgba) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();
    assert_eq!(pixel_at(&mono_rgba, w, 16, 32), [0, 0, 0, 255]);
    assert_eq!(pixel_at(&mono_rgba, w, 48, 32), [255, 255, 255, 255]);

    // Turn off white expression -> right side discards to transparent!
    doc.layer_mut("l1").unwrap().meta.mono_express_white = Some(false);
    let (w, _, mono_no_white) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();
    assert_eq!(pixel_at(&mono_no_white, w, 16, 32), [0, 0, 0, 255]);
    assert_eq!(pixel_at(&mono_no_white, w, 48, 32)[3], 0);

    // Two-tone Layer Color Tint: black -> #ff0000, white -> #0000ff
    {
        let m = &mut doc.layer_mut("l1").unwrap().meta;
        m.mono_express_white = Some(true);
        m.layer_color_enabled = Some(true);
        m.layer_color = Some("#ff0000".into());
        m.layer_sub_color = Some("#0000ff".into());
    }
    let (w, _, tint_rgba) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();
    assert_eq!(pixel_at(&tint_rgba, w, 16, 32), [255, 0, 0, 255]);
    assert_eq!(pixel_at(&tint_rgba, w, 48, 32), [0, 0, 255, 255]);

    // 2. Screentone Halftone across all 4 dot shapes (Circle, Euclidean, Line, Diamond)
    for shape in [
        ToneDotShape::Circle,
        ToneDotShape::Euclidean,
        ToneDotShape::Line,
        ToneDotShape::Diamond,
    ] {
        let mut tdoc = make_empty_doc(&format!("doc-tone-{shape:?}"), 128, 128);
        let mut tmeta = LayerNodeMeta::new_raster("tone", "Tone");
        tmeta.tone_enabled = Some(true);
        tmeta.tone_frequency = Some(30.0); // 10 px cell at 300 DPI
        tmeta.tone_angle = Some(45.0);
        tmeta.tone_dot_shape = Some(shape);
        tmeta.tone_density = Some(45.0);
        tmeta.tone_density_type = Some(ToneDensityType::Specified);
        tdoc.layers.push(LayerNode {
            meta: tmeta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        fill_layer_rect(&mut tdoc, "tone", RectI32::new(0, 0, 128, 128), [0, 0, 0, 255]);

        let (_, _, tone_rgba) = renderer
            .render_document_flattened(&tdoc, None, &FlattenOptions::default())
            .unwrap();
        let mut ink_count = 0usize;
        let mut empty_count = 0usize;
        for px in tone_rgba.as_chunks::<4>().0 {
            if px[3] > 200 {
                ink_count += 1;
            } else if px[3] < 20 {
                empty_count += 1;
            }
        }
        let total = 128 * 128;
        let ratio = ink_count as f32 / total as f32;
        assert!(
            ink_count > 1000 && empty_count > 1000 && (ratio - 0.45).abs() < 0.12,
            "Screentone {shape:?}: expected ~45% 1-bit ink coverage, got ink={ink_count}, empty={empty_count}, ratio={ratio:.3}"
        );
    }
}

/// Every CSP tone shape, noise, texture tones and texture-roughened dots: the GPU result must keep
/// the requested density and match the CPU reference (`ToneEvaluator`) pixel for pixel.
#[test]
fn test_gpu_screentone_all_shapes_and_textures_match_cpu_reference() {
    use crate::compositor::tone_maps::{self, ToneEvaluator, ToneParams, ALL_TONE_SHAPES};
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(128, 128) else {
        return;
    };

    // A user texture: smooth diagonal gradient plus hashed grain.
    let (tw, th) = (64u32, 64u32);
    let gray: Vec<u8> = (0..tw * th)
        .map(|i| {
            let (x, y) = (i % tw, i / tw);
            let h = (x.wrapping_mul(73856093) ^ y.wrapping_mul(19349663)) % 97;
            ((x + y) * 2 + h) as u8
        })
        .collect();
    tone_maps::register_user_tone_texture("user:gputest", "gpu test", tw, th, gray, true, true).unwrap();

    let mut cases: Vec<(String, Box<dyn Fn(&mut LayerNodeMeta)>)> = Vec::new();
    for shape in ALL_TONE_SHAPES {
        cases.push((format!("{shape:?}"), Box::new(move |m: &mut LayerNodeMeta| m.tone_dot_shape = Some(shape))));
    }
    cases.push((
        "paper texture".into(),
        Box::new(|m: &mut LayerNodeMeta| {
            m.tone_dot_shape = Some(ToneDotShape::Texture);
            m.tone_texture_id = Some("paper:cold-press-watercolor".into());
        }),
    ));
    cases.push((
        "user texture 250%".into(),
        Box::new(|m: &mut LayerNodeMeta| {
            m.tone_dot_shape = Some(ToneDotShape::Texture);
            m.tone_texture_id = Some("user:gputest".into());
            m.tone_texture_scale = Some(250.0);
            m.tone_texture_invert = Some(true);
        }),
    ));
    cases.push((
        "rough hearts".into(),
        Box::new(|m: &mut LayerNodeMeta| {
            m.tone_dot_shape = Some(ToneDotShape::Heart);
            m.tone_texture_id = Some("tone:pebble".into());
            m.tone_texture_mix = Some(60.0);
            m.tone_offset_x = Some(3.0);
            m.tone_offset_y = Some(-5.0);
        }),
    ));

    let (w, h) = (128u32, 128u32);
    let density = 0.45f32;
    for (name, apply) in &cases {
        let mut tdoc = make_empty_doc("doc-tone-all", w, h);
        let mut tmeta = LayerNodeMeta::new_raster("tone", "Tone");
        tmeta.tone_enabled = Some(true);
        tmeta.tone_frequency = Some(30.0);
        tmeta.tone_angle = Some(45.0);
        tmeta.tone_density = Some(density * 100.0);
        tmeta.tone_density_type = Some(ToneDensityType::Specified);
        apply(&mut tmeta);
        let cpu = ToneEvaluator::new(&ToneParams::from_meta(&tmeta), 300.0);
        tdoc.layers.push(LayerNode {
            meta: tmeta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        fill_layer_rect(&mut tdoc, "tone", RectI32::new(0, 0, w, h), [0, 0, 0, 255]);

        let (rw, _, rgba) = renderer
            .render_document_flattened(&tdoc, None, &FlattenOptions::default())
            .unwrap();
        let mut ink = 0usize;
        let mut mismatch = 0usize;
        for y in 0..h {
            for x in 0..w {
                let gpu_ink = pixel_at(&rgba, rw, x, y)[3] > 127;
                ink += gpu_ink as usize;
                if gpu_ink != cpu.ink(x as i64, y as i64, density) {
                    mismatch += 1;
                }
            }
        }
        let total = (w * h) as f32;
        let ratio = ink as f32 / total;
        let mismatch_ratio = mismatch as f32 / total;
        eprintln!("tone {name}: coverage {ratio:.3}, cpu mismatch {:.3}%", mismatch_ratio * 100.0);
        assert!(
            (ratio - density).abs() < 0.08,
            "{name}: GPU ink coverage {ratio:.3} too far from {density}"
        );
        assert!(
            mismatch_ratio < 0.01,
            "{name}: GPU and CPU reference disagree on {:.2}% of pixels",
            mismatch_ratio * 100.0
        );
    }
}

#[test]
fn test_gpu_adjustment_layers_all_4_types() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(64, 64) else {
        return;
    };

    let run_adj = |renderer: &mut GpuRenderer,
                   id: &str,
                   base_rgba: [u8; 4],
                   adj_json: serde_json::Value|
     -> [u8; 4] {
        let mut doc = make_empty_doc(id, 32, 32);
        let mut adj = LayerNodeMeta::new_raster("adj", "Adj");
        adj.layer_type = LayerType::Adjustment;
        adj.adjustment_data = Some(adj_json);
        let base = LayerNodeMeta::new_raster("base", "Base");
        doc.layers.push(LayerNode {
            meta: adj,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.layers.push(LayerNode {
            meta: base,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        fill_layer_rect(&mut doc, "base", RectI32::new(0, 0, 32, 32), base_rgba);
        let (w, _, rgba) = renderer
            .render_document_flattened(&doc, None, &FlattenOptions::default())
            .unwrap();
        pixel_at(&rgba, w, 16, 16)
    };

    // 1. Curves (invert RGB)
    let curves_px = run_adj(
        &mut renderer,
        "doc-adj-curves",
        [50, 100, 200, 255],
        serde_json::json!({ "type": "curves", "curves": { "rgb": [[0, 255], [255, 0]] } }),
    );
    assert!(
        (curves_px[0] as i32 - 205).abs() <= 3
            && (curves_px[1] as i32 - 155).abs() <= 3
            && (curves_px[2] as i32 - 55).abs() <= 3,
        "Curves invert got {curves_px:?}"
    );

    // 2. Levels (blackPoint 64, whitePoint 192 -> 128 stays ~128, 32 clamps to 0, 220 clamps to 255)
    let lv_low = run_adj(
        &mut renderer,
        "doc-adj-lv-low",
        [32, 128, 220, 255],
        serde_json::json!({ "type": "levels", "blackPoint": 64, "whitePoint": 192, "gamma": 1.0, "outputMin": 0, "outputMax": 255, "channel": "rgb" }),
    );
    assert!(lv_low[0] <= 2 && (lv_low[1] as i32 - 128).abs() <= 3 && lv_low[2] >= 253, "Levels got {lv_low:?}");

    // 3. Gradient Map (dark -> blue, bright -> yellow)
    let gm_dark = run_adj(
        &mut renderer,
        "doc-adj-gm-dark",
        [10, 10, 10, 255],
        serde_json::json!({
            "type": "gradient-map",
            "interpolation": "linear",
            "stops": [{ "position": 0.0, "color": "#0000ff" }, { "position": 1.0, "color": "#ffff00" }]
        }),
    );
    assert!(gm_dark[2] > 230 && gm_dark[0] < 20, "GradientMap dark got {gm_dark:?}");

    // 4. Color Balance (shift midtones toward warm red + preserveLuminosity)
    let cb_px = run_adj(
        &mut renderer,
        "doc-adj-cb",
        [128, 128, 128, 255],
        serde_json::json!({
            "type": "color-balance",
            "shadows": [0, 0, 0],
            "midtones": [80, 0, -80],
            "highlights": [0, 0, 0],
            "preserveLuminosity": true
        }),
    );
    assert!(cb_px[0] > cb_px[2] + 60, "ColorBalance warm shift got {cb_px:?}");
    let lum = 0.299 * cb_px[0] as f32 + 0.587 * cb_px[1] as f32 + 0.114 * cb_px[2] as f32;
    assert!((lum - 128.0).abs() < 4.0, "ColorBalance preserveLuminosity got lum={lum}, px={cb_px:?}");
}

#[test]
fn test_gpu_layer_styles_and_lru_cache_hits() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(256, 256) else {
        return;
    };

    let mut doc = make_empty_doc("doc-styles", 256, 256);
    let mut meta = LayerNodeMeta::new_raster("styled", "Styled");
    meta.styles = Some(serde_json::json!({
        "stroke": { "enabled": true, "size": 8, "color": "#ff0000", "opacity": 1.0, "position": "outside" },
        "dropShadow": { "enabled": true, "color": "#0000ff", "opacity": 0.9, "offsetX": 20, "offsetY": 20, "blur": 4, "spread": 0 },
        "outerGlow": { "enabled": true, "color": "#00ff00", "opacity": 0.8, "blur": 12, "spread": 0 }
    }));
    doc.layers.push(LayerNode {
        meta,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    fill_layer_rect(&mut doc, "styled", RectI32::new(80, 80, 64, 64), [255, 255, 255, 255]);

    let (w, _, rgba) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();
    // Square center (112, 112) -> white layer body
    assert_eq!(pixel_at(&rgba, w, 112, 112), [255, 255, 255, 255]);
    // 4px outside left edge (76, 112) -> red outside stroke!
    let stroke_px = pixel_at(&rgba, w, 76, 112);
    assert!(stroke_px[0] > 200 && stroke_px[2] < 40 && stroke_px[3] > 200, "Stroke got {stroke_px:?}");
    // Offset (+20, +20) beyond bottom-right (154, 154) -> blue drop shadow!
    let shadow_px = pixel_at(&rgba, w, 154, 154);
    assert!(shadow_px[2] > 100 && shadow_px[3] > 80, "DropShadow got {shadow_px:?}");

    // Verify LRU StyledLayerCache hits when rendering viewport twice identically
    let vp = ViewportRect { x_px: 0, y_px: 0, width_px: 256, height_px: 256, dpr: 1.0 };
    let cam = CameraState { pan_x: 128.0, pan_y: 128.0, zoom: 1.0, ..Default::default() };
    let display = CompositorDisplayConfig { layer_stack_caching: false, ..Default::default() };
    renderer.render_document_frame(&doc, None, &display, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
    let (hits1, rebuilds1) = renderer.compositor().styled_cache_stats();
    assert_eq!(rebuilds1, 1);
    renderer.render_document_frame(&doc, None, &display, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
    let (hits2, rebuilds2) = renderer.compositor().styled_cache_stats();
    assert_eq!(rebuilds2, 1, "Unchanged styled layer must NOT rebuild blur/style passes");
    assert_eq!(hits2, hits1 + 1, "Styled layer cache hit must increment");
}

#[test]
fn test_gpu_3slice_cache_live_stroke_display_passes_and_chunked_flatten() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(256, 256) else {
        return;
    };

    let mut doc = make_empty_doc("doc-3slice", 256, 256);
    let mut upper_mul = LayerNodeMeta::new_raster("upper", "Upper Blue Multiply");
    upper_mul.blend_mode = BlendMode::Multiply;
    let active = LayerNodeMeta::new_raster("active", "Active");
    let onion = LayerNodeMeta::new_raster("onion-cel", "Onion Cel");
    let bottom = LayerNodeMeta::new_raster("bottom", "Bottom White");

    for m in [upper_mul, active, onion, bottom] {
        doc.layers.push(LayerNode {
            meta: m,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
    }
    doc.active_layer_id = Some("active".into());

    fill_layer_rect(&mut doc, "bottom", RectI32::new(0, 0, 256, 256), [255, 255, 255, 255]);
    fill_layer_rect(&mut doc, "upper", RectI32::new(0, 0, 256, 256), [128, 128, 255, 255]);
    fill_layer_rect(&mut doc, "onion-cel", RectI32::new(10, 10, 40, 40), [0, 0, 0, 255]);

    let vp = ViewportRect { x_px: 0, y_px: 0, width_px: 256, height_px: 256, dpr: 1.0 };
    let cam = CameraState { pan_x: 128.0, pan_y: 128.0, zoom: 1.0, ..Default::default() };
    let mut display = CompositorDisplayConfig {
        show_checkerboard: false,
        layer_stack_caching: true,
        ..Default::default()
    };
    // Hide onion cel as regular layer via animation override, show it ONLY as cyan onion skin!
    display.cel_visibility_overrides.insert("onion-cel".into(), false);
    display.onion_skin_frames.push(OnionSkinFrame {
        layer_id: "onion-cel".into(),
        tint: [0.0, 1.0, 1.0],
        opacity: 0.5,
    });

    // Frame 1: builds below & above 3-slice caches
    renderer.render_document_frame(&doc, None, &display, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
    let st1 = renderer.stack_cache_stats();
    assert_eq!(st1.below_rebuilds, 1);
    assert_eq!(st1.above_rebuilds, 1);

    // Frame 2 & 3: stream live red brush dabs onto `active` (dirty-rect scissor path!)
    let dab1 = [DabInstance {
        center_doc: [128.0, 128.0],
        radius_doc: 24.0,
        hardness: 1.0,
        color_rgba: [1.0, 0.0, 0.0, 1.0],
    }];
    renderer.render_document_frame(&doc, None, &display, &vp, &cam, &dab1, false, true, &CursorConfig::default(), None, true);
    let dab2 = [DabInstance {
        center_doc: [140.0, 128.0],
        radius_doc: 24.0,
        hardness: 1.0,
        color_rgba: [1.0, 0.0, 0.0, 1.0],
    }];
    renderer.render_document_frame(&doc, None, &display, &vp, &cam, &dab2, false, true, &CursorConfig::default(), None, true);

    let st3 = renderer.stack_cache_stats();
    assert_eq!(st3.below_rebuilds, 1, "Live strokes must NOT rebuild below_active_cache");
    assert_eq!(st3.above_rebuilds, 1, "Live strokes must NOT rebuild above_active_cache");
    assert!(st3.cache_hits >= 2, "Expected 3-slice cache hits during live stroke, got {st3:?}");

    // Verify WYSIWYG in-stack compositing: live red dab at (140, 128) UNDERNEATH upper Multiply (128,128,255)
    // yields dark red (~128, 0, 0) instead of raw bright red (255, 0, 0)!
    let (w, _, vp_rgba) = renderer.readback_headless_rgba8().unwrap();
    let dab_px = pixel_at(&vp_rgba, w, 140, 128);
    assert!(
        (dab_px[0] as i32 - 128).abs() <= 6 && dab_px[1] <= 6 && dab_px[2] <= 6,
        "Live stroke must composite in-stack underneath upper Multiply layer! got {dab_px:?}"
    );
    // Verify onion skin tinted cyan ghost at (25, 25)
    let onion_px = pixel_at(&vp_rgba, w, 25, 25);
    assert!(onion_px[1] > onion_px[0] + 20, "Expected cyan onion skin tint, got {onion_px:?}");

    renderer.clear_live_stroke();

    // Display pass: Value Check (linear-Rec.709 perceptual grayscale) + CMYK Soft Proof + Gamut Warning
    let mut color_doc = make_empty_doc("doc-display-passes", 128, 128);
    let cmeta = LayerNodeMeta::new_raster("c", "Color");
    color_doc.layers.push(LayerNode {
        meta: cmeta,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    // Left: pure neon green (0, 255, 0) [out of CMYK gamut!]; right: pure blue (0, 0, 255)
    fill_layer_rect(&mut color_doc, "c", RectI32::new(0, 0, 64, 128), [0, 255, 0, 255]);
    fill_layer_rect(&mut color_doc, "c", RectI32::new(64, 0, 64, 128), [0, 0, 255, 255]);

    // Value check ON -> equal RGB channels, and green has much higher perceptual luminance than blue!
    let (_, _, vc_rgba) = renderer
        .render_document_flattened(
            &color_doc,
            None,
            &FlattenOptions {
                fill_white_background: true,
                apply_value_check: true,
                ..Default::default()
            },
        )
        .unwrap();
    let vc_g = pixel_at(&vc_rgba, 128, 32, 64);
    let vc_b = pixel_at(&vc_rgba, 128, 96, 64);
    assert!((vc_g[0] as i32 - vc_g[1] as i32).abs() <= 1 && (vc_g[1] as i32 - vc_g[2] as i32).abs() <= 1);
    assert!(vc_g[0] > vc_b[0] + 100, "Perceptual luminance green ({vc_g:?}) must exceed blue ({vc_b:?})");

    // Soft Proof + Gamut Warning across all 3 standards -> neon green triggers gamut warning color (#ff00ff)!
    for standard in [
        CmykStandard::JapanColor2001,
        CmykStandard::UsWebCoatedSwop,
        CmykStandard::IsoCoatedV2,
    ] {
        let (_, _, sp_rgba) = renderer
            .render_document_flattened(
                &color_doc,
                None,
                &FlattenOptions {
                    fill_white_background: true,
                    apply_soft_proof: true,
                    soft_proof: SoftProofConfig {
                        enabled: true,
                        standard,
                        gamut_warning: true,
                        gamut_warning_color: "#ff00ff".into(),
                    },
                    ..Default::default()
                },
            )
            .unwrap();
        let warn_px = pixel_at(&sp_rgba, 128, 32, 64);
        assert!(
            warn_px[0] > 240 && warn_px[1] < 15 && warn_px[2] > 240,
            "CMYK Soft Proof {standard:?} gamut warning should flag neon green as #ff00ff, got {warn_px:?}"
        );
    }

    // Chunked (>2048px) seamless document flatten across chunk boundary x = 2048
    let mut wide_doc = make_empty_doc("doc-chunked", 2400, 128);
    wide_doc.layers.push(LayerNode {
        meta: LayerNodeMeta::new_raster("wide", "Wide"),
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    fill_layer_rect(&mut wide_doc, "wide", RectI32::new(0, 0, 2400, 128), [42, 180, 99, 255]);
    let (ww, wh, wide_rgba) = renderer
        .render_document_flattened(&wide_doc, None, &FlattenOptions::default())
        .unwrap();
    assert_eq!((ww, wh), (2400, 128));
    assert_eq!(pixel_at(&wide_rgba, ww, 2047, 64), [42, 180, 99, 255]);
    assert_eq!(pixel_at(&wide_rgba, ww, 2048, 64), [42, 180, 99, 255]);
    assert_eq!(pixel_at(&wide_rgba, ww, 2399, 64), [42, 180, 99, 255]);
}

// ============================================================================
// Targeted Audit Regression Tests (Clipping Atop, FrameArenas Flush, CoW RAM,
// clip_color Dual Bounds, Lazy CompositorTargets & Export Cleanup)
// ============================================================================

/// Regression Test 1: Clipped opaque blue over 50%-alpha red base MUST produce pure blue
/// at strictly 50% alpha (NO alpha bloat to 75%, NO purple bleed from red showing through!).
#[test]
fn test_dx12_clipping_mask_source_atop_no_alpha_bloat_or_color_bleed() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(128, 128) else {
        return;
    };

    let mut doc = make_empty_doc("doc-clip-atop", 128, 128);
    let mut clip_blue = LayerNodeMeta::new_raster("clip-blue", "Clip Blue");
    clip_blue.clipped = Some(true);
    clip_blue.blend_mode = BlendMode::Normal;
    let base_red = LayerNodeMeta::new_raster("base-red", "Base Red");

    doc.layers.push(LayerNode {
        meta: clip_blue,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    doc.layers.push(LayerNode {
        meta: base_red,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });

    // Base = 50% alpha pure red; Clipped child = 100% opaque pure blue
    fill_layer_rect(&mut doc, "base-red", RectI32::new(16, 16, 96, 96), [255, 0, 0, 128]);
    fill_layer_rect(&mut doc, "clip-blue", RectI32::new(0, 0, 128, 128), [0, 0, 255, 255]);

    let _ = renderer.sync_document(&mut doc, None);
    let (_, _, rgba) = renderer
        .render_document_flattened(
            &doc,
            None,
            &FlattenOptions {
                fill_white_background: false,
                ..Default::default()
            },
        )
        .expect("flatten clipped source-atop");

    // Outside base: strictly transparent
    let outside = pixel_at(&rgba, 128, 4, 4);
    assert_eq!(outside, [0, 0, 0, 0], "Clipped child must not leak outside base");

    // Inside base: pure blue [0, 0, 255] at strictly 50% alpha (~128), NO alpha bloat (~191), NO purple bleed!
    let inside = pixel_at(&rgba, 128, 64, 64);
    assert!(
        inside[0] <= 2 && inside[1] <= 2 && inside[2] >= 253,
        "Clipped opaque blue over 50% red must be pure blue with zero purple bleed, got {inside:?}"
    );
    assert!(
        (inside[3] as i32 - 128).abs() <= 2,
        "Clipped layer must preserve base alpha (~128) with zero alpha bloat to 191, got {inside:?}"
    );

    // Stack a SECOND clipped opaque green layer on top — alpha must STILL remain strictly 128 (never 223)!
    let mut clip_green = LayerNodeMeta::new_raster("clip-green", "Clip Green");
    clip_green.clipped = Some(true);
    clip_green.blend_mode = BlendMode::Normal;
    doc.layers.insert(
        0,
        LayerNode {
            meta: clip_green,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        },
    );
    fill_layer_rect(&mut doc, "clip-green", RectI32::new(0, 0, 128, 128), [0, 255, 0, 255]);
    let _ = renderer.sync_document(&mut doc, None);
    let (_, _, rgba2) = renderer
        .render_document_flattened(
            &doc,
            None,
            &FlattenOptions {
                fill_white_background: false,
                ..Default::default()
            },
        )
        .expect("flatten double clipped source-atop");
    let inside2 = pixel_at(&rgba2, 128, 64, 64);
    assert!(
        inside2[0] <= 2 && inside2[1] >= 253 && inside2[2] <= 2,
        "Second clipped opaque green must be pure green, got {inside2:?}"
    );
    assert!(
        (inside2[3] as i32 - 128).abs() <= 2,
        "Double clipped stack must STILL preserve base alpha (~128), got {inside2:?}"
    );
}

/// Regression Test 2: `FrameArenas::ensure_capacity` flushes atomically BEFORE pushing a draw's
/// uniform + geometry so mid-frame flushes NEVER corrupt uniform offsets for subsequent draws.
#[test]
fn test_dx12_frame_arenas_mid_frame_flush_preserves_uniform_offsets() {
    use crate::compositor::renderer::{FrameArenas, TileInstanceGpu};

    let _dx12_guard = crate::lock_dx12_test();
    let Some(renderer) = try_headless_renderer(64, 64) else {
        return;
    };
    let device = renderer.device();
    let queue = renderer.queue();

    let inst_bytes = std::mem::size_of::<TileInstanceGpu>();
    // Tiny tile instance arena that holds exactly 1 instance so Draw 2 MUST trigger a flush!
    let mut arenas = FrameArenas::new_with_capacities(device, 256 * 8, inst_bytes, 64, 64);
    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("test-frame-arenas-flush"),
    });

    let inst = TileInstanceGpu {
        tile_origin_doc: [0.0, 0.0],
        tile_size_doc: [256.0, 256.0],
        atlas_slice: 0,
        mask_slice: -1,
        mask_default: 1.0,
        _pad: 0.0,
        neighbors_cardinal: [-2; 4],
        neighbors_diag: [-2; 4],
        mask_neighbors_cardinal: [-1; 4],
        mask_neighbors_diag: [-1; 4],
    };

    // Draw 1: fits cleanly in initial capacity (0 flushes)
    let u_draw1: [u32; 4] = [0x1111_1111, 0x2222_2222, 0x3333_3333, 0x4444_4444];
    arenas.ensure_capacity(device, queue, &mut encoder, std::mem::size_of_val(&u_draw1), inst_bytes, 0, 0);
    let u0 = arenas.push_uniform(device, queue, &mut encoder, &u_draw1);
    let (s0, e0) = arenas.push_tile_instances(device, queue, &mut encoder, &[inst]);
    assert_eq!(arenas.flush_count(), 0);
    assert_eq!(u0, 0);
    assert_eq!((s0, e0), (0, inst_bytes as u64));

    // Draw 2: tile instance arena is full! ensure_capacity MUST flush BEFORE pushing u_draw2,
    // so u_draw2 lands cleanly at offset 0 of the post-flush staging buffer and push_tile_instances
    // does NOT trigger a second mid-draw flush that wipes u_draw2!
    let u_draw2: [u32; 4] = [0xDEAD_BEEF, 0xCAFE_BABE, 0xA1B2_C3D4, 0x55AA_66BB];
    arenas.ensure_capacity(
        device,
        queue,
        &mut encoder,
        std::mem::size_of_val(&u_draw2),
        inst_bytes * 2,
        0,
        0,
    );
    assert_eq!(arenas.flush_count(), 1, "ensure_capacity must flush before Draw 2");
    let u1 = arenas.push_uniform(device, queue, &mut encoder, &u_draw2);
    let (s1, e1) = arenas.push_tile_instances(device, queue, &mut encoder, &[inst, inst]);
    assert_eq!(
        arenas.flush_count(),
        1,
        "push_uniform + push_tile_instances must NOT split across a flush after ensure_capacity"
    );
    assert_eq!(u1, 0);
    assert_eq!((s1, e1), (0, (inst_bytes * 2) as u64));

    let staging = arenas.uniform_staging_slice();
    assert!(
        staging.len() >= std::mem::size_of_val(&u_draw2),
        "Post-flush uniform staging must retain Draw 2's uniform bytes"
    );
    assert_eq!(
        &staging[u1 as usize..u1 as usize + std::mem::size_of_val(&u_draw2)],
        bytemuck::bytes_of(&u_draw2),
        "Draw 2 uniform bytes at u_off must remain intact after geometry push"
    );
    queue.submit(Some(encoder.finish()));
}

/// Regression Test 3: `TieredMemoryManager::enforce_budget` MUST never clone CoW-shared tiles
/// (increasing RAM!) and `DocumentManager::enforce_memory_budget` MUST LZ4-compress / page cold
/// `doc.history` undo tiles while keeping Undo/Redo pixel-exact.
#[test]
fn test_tiered_memory_cow_shared_never_increases_ram_and_compresses_history() {
    use crate::document::DocumentManager;
    use crate::memory::tiered::{EvictionContext, ManagedTileSlot};
    use crate::memory::{
        InMemoryScratchBackend, MemoryBudgetConfig, TieredMemoryManager, ViewportFrustum,
    };
    use crate::tiles::{CowTileDelta, TileCoord, TileData, TileKind, TileStorage, BYTES_32BIT};
    use std::sync::Arc;

    // Part A: Externally shared Arc<TileData> (strong_count > 1 outside managed slots) must NOT be
    // CoW-cloned by TieredMemoryManager::enforce_budget!
    let make_noisy_tile = |seed: u32| -> Arc<TileData> {
        let mut raw = vec![0u8; BYTES_32BIT];
        let mut x = seed ^ 0x9E37_79B9;
        for b in &mut raw {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            *b = (x & 0xFF) as u8;
        }
        Arc::new(TileData::from_raw_auto_compact(
            TileFormat::Color32Bit,
            TileKind::Raster,
            raw,
        ))
    };

    let scratch = Arc::new(InMemoryScratchBackend::new());
    let mgr_tiered = TieredMemoryManager::new(
        MemoryBudgetConfig {
            ram_budget_bytes: 1024, // tiny budget to force aggressive demotion
            vram_budget_bytes: 1024,
            max_history_steps: 50,
            offload_inactive_tabs: true,
        },
        Arc::clone(&scratch) as Arc<dyn crate::memory::ScratchBackend>,
    );

    let mut tile = make_noisy_tile(42);
    let external_owner = Arc::clone(&tile);
    assert_eq!(Arc::strong_count(&tile), 2);
    let before_ram = tile.ram_bytes();
    assert!(before_ram >= BYTES_32BIT);

    let (compressed, paged, bytes_freed) = mgr_tiered
        .enforce_budget(
            vec![ManagedTileSlot {
                doc_id: "d",
                layer_id: "l",
                kind: TileKind::Raster,
                coord: TileCoord::new(0, 0),
                is_history: false,
                tile: &mut tile,
            }],
            &EvictionContext::default(),
        )
        .expect("enforce_budget");

    assert_eq!(
        compressed, 0,
        "Externally shared CoW tile must not be cloned/compressed"
    );
    assert_eq!(
        paged, 0,
        "Externally shared CoW tile must not be cloned/evicted"
    );
    assert_eq!(bytes_freed, 0);
    assert!(
        Arc::ptr_eq(&tile, &external_owner),
        "CoW-shared Arc must NOT be forked into a second RAM buffer!"
    );

    // Part B: DocumentManager::enforce_memory_budget includes doc.history tiles, deduplicates
    // shared Arcs, compresses/pages cold undo tiles, and NEVER increases RAM!
    let doc_scratch = Arc::new(InMemoryScratchBackend::new());
    let mut doc_mgr = DocumentManager::new(
        MemoryBudgetConfig {
            ram_budget_bytes: 300 * 1024, // tightly fits ~1 raw tile so history MUST demote
            vram_budget_bytes: 64 * 1024 * 1024,
            max_history_steps: 50,
            offload_inactive_tabs: true,
        },
        Arc::clone(&doc_scratch) as Arc<dyn crate::memory::ScratchBackend>,
    );
    doc_mgr.create_document(
        "doc-hist-mem",
        "HistMem",
        CanvasDimensions {
            width: 512,
            height: 512,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
    );
    doc_mgr.set_viewport_frustum(Some(ViewportFrustum {
        min_x: 0,
        min_y: 0,
        max_x: 256,
        max_y: 256,
    }));

    let lid = doc_mgr
        .active_document()
        .unwrap()
        .active_layer_id
        .clone()
        .unwrap();

    // Record 4 sequential noisy strokes on tile (0,0) -> creates 4 history entries holding raw 256 KB tiles
    let mut expected_snapshots: Vec<Vec<u8>> = Vec::new();
    for step in 0..4u32 {
        let mut raw = vec![0u8; BYTES_32BIT];
        for (idx, chunk) in raw.chunks_exact_mut(4).enumerate() {
            // Compressible but non-solid structured pattern (high LZ4 ratio)
            let v = ((idx / 16) as u8).wrapping_add((step * 37) as u8);
            chunk.copy_from_slice(&[v, v.wrapping_mul(3), step as u8 * 50, 255]);
        }
        expected_snapshots.push(raw.clone());
        let new_tile = Arc::new(TileData::from_raw_auto_compact(
            TileFormat::Color32Bit,
            TileKind::Raster,
            raw,
        ));
        let doc = doc_mgr.active_document_mut().unwrap();
        let before = doc.layer(&lid).unwrap().grid.tiles.get(&TileCoord::new(0, 0)).cloned();
        doc.layer_mut(&lid)
            .unwrap()
            .grid
            .set_tile(TileCoord::new(0, 0), Arc::clone(&new_tile));
        doc.record_stroke_deltas(
            &lid,
            "brush",
            &format!("Stroke {step}"),
            vec![CowTileDelta {
                layer_id: lid.clone(),
                kind: TileKind::Raster,
                coord: TileCoord::new(0, 0),
                before,
                after: Some(new_tile),
                remote_epoch: 0,
            }],
            Some("local".to_string()),
            Some(format!("s-{step}")),
        );
    }

    let ram_before = doc_mgr.memory_stats().ram_total_bytes;
    let (compressed_b, paged_b, bytes_freed_b) =
        doc_mgr.enforce_memory_budget().expect("doc enforce_memory_budget");
    let ram_after = doc_mgr.memory_stats().ram_total_bytes;
    assert!(
        ram_after <= ram_before,
        "enforce_memory_budget must NEVER increase RAM: before={ram_before} after={ram_after}"
    );
    assert!(
        (compressed_b > 0 || paged_b > 0) && bytes_freed_b > 0,
        "Cold history tiles must actually be LZ4-compressed or paged to disk: compressed={compressed_b}, paged={paged_b}, freed={bytes_freed_b}"
    );
    // Verify at least one history tile actually transitioned out of Raw storage
    let any_demoted_in_history = {
        let doc = doc_mgr.active_document().unwrap();
        doc.history.entries().iter().any(|e| {
            e.tile_deltas.iter().any(|d| {
                d.before
                    .as_ref()
                    .is_some_and(|t| !matches!(t.storage, TileStorage::Raw(_)))
                    || d.after
                        .as_ref()
                        .is_some_and(|t| !matches!(t.storage, TileStorage::Raw(_)))
            })
        })
    };
    assert!(
        any_demoted_in_history,
        "doc.history entries must hold compressed/disk-paged tiles after budget enforcement"
    );

    // Undo all the way back to step 0 and verify exact pixel integrity from compressed/paged history!
    let scratch_ref = Arc::clone(doc_mgr.scratch_backend());
    for target_step in (0..3usize).rev() {
        let doc = doc_mgr.active_document_mut().unwrap();
        let _ = doc.undo();
        let tile = doc
            .layer(&lid)
            .unwrap()
            .grid
            .tiles
            .get(&TileCoord::new(0, 0))
            .expect("tile present after undo");
        let restored = tile
            .to_rgba8(Some(scratch_ref.as_ref()), false)
            .expect("materialize demoted history tile");
        assert_eq!(
            restored, expected_snapshots[target_step],
            "Undo to step {target_step} must restore exact pixels from compressed/paged history"
        );
    }
}

/// Regression Test 4: `clip_color` MUST recompute `max(c)` after the `n < 0` clamp so
/// out-of-gamut colors with both `n < 0` and `x > 1` stay strictly in `[0..1]` without distortion.
#[test]
fn test_clip_color_dual_out_of_bounds_cpu_and_dx12() {
    use crate::compositor::shaders::blend_modes::clip_color_cpu;

    // Case 1: Both n < 0 AND x > 1 initially, AND after clamping n < 0, c.b is STILL > 1.0!
    // c = [-0.1, 0.9, 1.5], l = 0.3*(-0.1) + 0.59*0.9 + 0.11*1.5 = 0.666
    // After n < 0: c1 = [0.0, 0.869..., 1.391...] -> fresh max = 1.391..., NOT stale 1.5!
    let c1 = clip_color_cpu([-0.1, 0.9, 1.5]);
    for ch in c1 {
        assert!(
            ch.is_finite() && (0.0..=1.0 + 1e-5).contains(&ch),
            "clip_color_cpu must stay in [0..1], got {c1:?}"
        );
    }
    assert!(
        (c1[2] - 1.0).abs() < 1e-4,
        "Max channel after recomputing x must reach 1.0 (stale x would undershoot to ~0.958), got {c1:?}"
    );

    // Case 2: Both n < 0 AND x > 1 initially, but clamping n < 0 pulls ALL channels below 1.0!
    // c = [-0.8, 0.2, 1.2], l = 0.3*(-0.8) + 0.59*0.2 + 0.11*1.2 = 0.01
    // After n < 0: c = l + (c - l) * l / (l - n) = [0.0, 0.01234..., 0.02469...] -> max is 0.0247 < 1.0!
    // Stale x = 1.2 would erroneously trigger the x > 1 branch and blow up channels!
    let c2 = clip_color_cpu([-0.8, 0.2, 1.2]);
    let l2 = 0.3 * (-0.8f32) + 0.59 * 0.2 + 0.11 * 1.2;
    let expected_b2 = l2 + ((1.2 - l2) * l2) / (l2 - (-0.8));
    assert!(
        (c2[2] - expected_b2).abs() < 1e-4,
        "clip_color_cpu must NOT run x>1 branch once n<0 pulled max<=1: got {c2:?}, expected b={expected_b2}"
    );
    for ch in c2 {
        assert!(
            ch.is_finite() && (0.0..=1.0).contains(&ch),
            "clip_color_cpu must stay in [0..1], got {c2:?}"
        );
    }

    // DX12 GPU verification: BlendMode::Color with pure saturated blue over mid-bright yellow
    // exercises set_lum -> clip_color with both n < 0 and x > 1 in WGSL!
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(64, 64) else {
        return;
    };
    let mut doc = make_empty_doc("doc-clip-color-gpu", 64, 64);
    let mut top = LayerNodeMeta::new_raster("top", "Top Color");
    top.blend_mode = BlendMode::Color;
    let base = LayerNodeMeta::new_raster("base", "Base");
    doc.layers.push(LayerNode {
        meta: top,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    doc.layers.push(LayerNode {
        meta: base,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    fill_layer_rect(&mut doc, "base", RectI32::new(0, 0, 64, 64), [240, 240, 180, 255]);
    fill_layer_rect(&mut doc, "top", RectI32::new(0, 0, 64, 64), [0, 0, 255, 255]);
    let _ = renderer.sync_document(&mut doc, None);
    let (_, _, rgba) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .expect("flatten BlendMode::Color");
    let px = pixel_at(&rgba, 64, 32, 32);
    // Expected: set_lum([0,0,1], lum([240/255, 240/255, 180/255])) -> blue reaches 255 cleanly!
    let base_l = 0.3 * (240.0 / 255.0) + 0.59 * (240.0 / 255.0) + 0.11 * (180.0 / 255.0);
    let d = base_l - 0.11;
    let exp = clip_color_cpu([d, d, 1.0 + d]);
    let exp_u8 = [
        (exp[0] * 255.0).round() as i32,
        (exp[1] * 255.0).round() as i32,
        (exp[2] * 255.0).round() as i32,
    ];
    assert!(
        (px[0] as i32 - exp_u8[0]).abs() <= 2
            && (px[1] as i32 - exp_u8[1]).abs() <= 2
            && (px[2] as i32 - exp_u8[2]).abs() <= 2
            && px[3] == 255,
        "GPU BlendMode::Color must match clip_color_cpu: got {px:?}, expected {exp_u8:?}"
    );
}

/// Regression Test 5: `CompositorTargets` lazy allocation allocates only 1 surface (`final_scene`)
/// on a 1-layer blank canvas (instead of 14 eager full-viewport Rgba16Float targets), and
/// `export_targets` is immediately freed after `render_document_flattened` & `render_layer_thumbnail_gpu`.
#[test]
fn test_dx12_compositor_targets_lazy_allocation_and_export_cleanup() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(1024, 1024) else {
        return;
    };

    // Immediately after startup: ONLY `final_scene` is allocated (1 surface, not 14!)
    assert_eq!(
        renderer.compositor().targets_allocated_surface_count(),
        1,
        "Fresh WgpuCompositor must lazily allocate ONLY final_scene (1 surface)"
    );
    let startup_vram = renderer.compositor().targets_allocated_vram_bytes();
    // 1024×1024 Rgba16Float = 8 MB (14 eager surfaces would be 112+ MB!)
    assert!(
        startup_vram <= 16 * 1024 * 1024,
        "Startup compositor VRAM at 1024x1024 must be minimal (~8 MB), got {startup_vram} bytes"
    );

    // Render a 1-layer blank canvas frame: must STILL allocate only 1 surface!
    let doc = make_empty_doc("doc-blank-lazy", 1024, 1024);
    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 1024,
        height_px: 1024,
        dpr: 1.0,
    };
    let cam = CameraState {
        pan_x: 512.0,
        pan_y: 512.0,
        zoom: 1.0,
        ..CameraState::default()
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
    assert_eq!(
        renderer.compositor().targets_allocated_surface_count(),
        1,
        "1-layer blank canvas must NOT trigger allocation of optional compositor targets"
    );
    assert!(
        !renderer.compositor().has_export_targets(),
        "export_targets must be None before export"
    );

    // Run flattened export -> export_targets MUST be dropped after completion (zero permanent leak!)
    let (ew, eh, _) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .expect("flatten blank doc");
    assert_eq!((ew, eh), (1024, 1024));
    assert!(
        !renderer.compositor().has_export_targets(),
        "export_targets MUST be freed immediately after render_document_flattened!"
    );

    // Run layer thumbnail export -> export_targets MUST also be dropped after completion!
    let mut thumb_doc = make_empty_doc("doc-thumb-lazy", 512, 512);
    thumb_doc.layers.push(LayerNode {
        meta: LayerNodeMeta::new_raster("l1", "Layer 1"),
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    fill_layer_rect(&mut thumb_doc, "l1", RectI32::new(0, 0, 256, 256), [200, 100, 50, 255]);
    let _ = renderer.sync_document(&mut thumb_doc, None);
    let (tw, th, _) = renderer
        .render_layer_thumbnail_gpu(&thumb_doc, "l1", None, 64)
        .expect("render layer thumbnail");
    assert_eq!((tw, th), (64, 64));
    assert!(
        !renderer.compositor().has_export_targets(),
        "export_targets MUST be freed immediately after render_layer_thumbnail_gpu!"
    );
}

/// Regression Test: Thin black stroke crossing tile boundaries (`x=256`, `x=512`) must render
/// smoothly without cuts, dropouts, or left-edge sawtooth notches when zoomed out (LOD 0/1/2).
#[test]
fn test_dx12_zoomed_out_thin_line_across_tile_seam_has_no_cuts() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(512, 512) else {
        return;
    };

    let mut doc = make_empty_doc("doc-tile-seam-cut-regression", 1024, 1024);
    doc.layers.push(LayerNode {
        meta: LayerNodeMeta::new_raster("l1", "Lineart"),
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });

    // Draw a 4px-thick black horizontal band across x = 200..800 at y = 510..514,
    // crossing both x=256 (LOD-0 seam) and x=512 (LOD-0 + LOD-1 seam) cleanly!
    fill_layer_rect(
        &mut doc,
        "l1",
        RectI32::new(200, 510, 600, 4),
        [0, 0, 0, 255],
    );
    // Also draw a 4px-thick black diagonal crossing x=512 around y=256 (seam intersection!)
    for step in 0..200 {
        let x = 412 + step;
        let y = 156 + step;
        fill_layer_rect(
            &mut doc,
            "l1",
            RectI32::new(x, y, 4, 4),
            [0, 0, 0, 255],
        );
    }

    let _ = renderer.sync_document(&mut doc, None);
    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 512,
        height_px: 512,
        dpr: 1.0,
    };

    // Test at zoom = 0.5 (LOD 1), zoom = 0.42 (LOD 1 + non-power-of-two supersampling),
    // and zoom = 0.6 (LOD 0 + non-power-of-two supersampling) with fractional pan offsets
    // that place the tile seam right on subpixel edges.
    for &(zoom, pan_x, pan_y) in &[
        (0.5f32, 256.25f32, 256.25f32),
        (0.42f32, 256.3f32, 256.1f32),
        (0.6f32, 256.4f32, 256.2f32),
    ] {
        let cam = CameraState {
            pan_x,
            pan_y,
            zoom,
            ..CameraState::default()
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
        let (_, _, rgba) = renderer
            .readback_headless_rgba8()
            .expect("headless readback");

        // Project the horizontal stroke center (doc_y = 512) into screen Y and check continuity
        // across the x = 512 seam (which projects to screen_x = pan_x).
        let sy_center = (pan_y + (512.0 - 512.0) * zoom).round() as usize;
        let sx_seam = pan_x.round() as usize;
        let mut column_mins = Vec::new();
        for sx in (sx_seam - 20)..=(sx_seam + 20) {
            let mut min_luma = 255u8;
            for dy in -2i32..=2i32 {
                let sy = (sy_center as i32 + dy).clamp(0, 511) as usize;
                let idx = (sy * 512 + sx) * 4;
                min_luma = min_luma.min(rgba[idx]);
            }
            column_mins.push((sx, min_luma));
        }

        let avg_away: f32 = column_mins
            .iter()
            .filter(|(sx, _)| (*sx as i32 - sx_seam as i32).abs() >= 6)
            .map(|(_, v)| *v as f32)
            .sum::<f32>()
            / column_mins
                .iter()
                .filter(|(sx, _)| (*sx as i32 - sx_seam as i32).abs() >= 6)
                .count() as f32;

        for (sx, luma) in &column_mins {
            assert!(
                (*luma as f32 - avg_away).abs() <= 18.0,
                "Detected tile seam cut/notch at zoom={zoom}, sx={sx} (seam={sx_seam}): luma={luma}, avg_away={avg_away:.1}"
            );
        }
    }
}

// ============================================================================
// Wave 2A Comprehensive Verification Suite (Compositor, VRAM, Impasto, Cursor)
// ============================================================================

/// Wave 2A Pure Unit Verification:
/// - Unclamped `cursor_extent_css` (`thickness_ratio` in `0.05..=20.0`)
/// - 90° tilt alignment (`compute_cursor_total_angle_rad` matches `dynamics::compute_tilt_azimuth_rad`)
/// - 18 Hz marching-ants quantization & cadence (`GpuSelectionOverlay::quantized_ants_time`)
/// - Compiled `LayerTree` / `LayerStackPartition` cache hits & `ScissorRect::shift`
#[test]
fn test_wave2a_unit_cursor_tilt_extent_tree_cache_and_ants_throttle() {
    use crate::brush::dynamics::compute_tilt_azimuth_rad;
    use crate::compositor::stack_cache::ScissorRect;
    use crate::gpu::{compute_cursor_total_angle_rad, cursor_extent_css};
    use crate::selection::GpuSelectionOverlay;
    use crate::types::CursorRotationSource;

    // 1. Unclamped thickness_ratio up to 20.0 (previously clamped to 1.0!)
    let wide_cfg = CursorConfig {
        size: 40.0,
        thickness_ratio: 4.0,
        thickness_vertical: false,
        ..CursorConfig::default()
    };
    let (w, h) = cursor_extent_css(&wide_cfg, 40.0);
    assert!(
        (h - 40.0).abs() < 1e-3 && (w - 10.0).abs() < 1e-3,
        "thickness_ratio=4.0 horizontal must produce (10, 40), got ({w}, {h})"
    );
    let vert_cfg = CursorConfig {
        size: 40.0,
        thickness_ratio: 4.0,
        thickness_vertical: true,
        ..CursorConfig::default()
    };
    let (vw, vh) = cursor_extent_css(&vert_cfg, 40.0);
    assert!(
        (vw - 40.0).abs() < 1e-3 && (vh - 10.0).abs() < 1e-3,
        "thickness_ratio=4.0 vertical must produce (40, 10), got ({vw}, {vh})"
    );

    // 2. 90° tilt orientation alignment across normal, rotated, and flipped cameras
    let tilt_cfg = CursorConfig {
        rotation_source: CursorRotationSource::Tilt,
        tip_angle_deg: 15.0,
        orientation_offset_deg: 0.0,
        ..CursorConfig::default()
    };
    for &(tx, ty) in &[(30.0f32, 0.0f32), (0.0, 30.0), (0.0, -30.0), (20.0, 20.0), (-15.0, 25.0)] {
        let dab_az_deg = compute_tilt_azimuth_rad(tx, ty).to_degrees();
        let engine_dyn_deg = tx.atan2(-ty).to_degrees();
        for &(cam_rot, flip_x, flip_y) in &[
            (0.0f32, false, false),
            (37.0, false, false),
            (-25.0, true, false),
            (90.0, true, true),
        ] {
            let cam = CameraState {
                rotation: cam_rot,
                flip_x,
                flip_y,
                ..CameraState::default()
            };
            let flip_sign = if flip_x ^ flip_y { -1.0 } else { 1.0 };
            let expected_deg = cam_rot + flip_sign * (15.0 + dab_az_deg);
            let actual_deg = compute_cursor_total_angle_rad(&tilt_cfg, &cam, engine_dyn_deg).to_degrees();
            let diff = ((actual_deg - expected_deg + 540.0).rem_euclid(360.0)) - 180.0;
            assert!(
                diff.abs() < 1e-3,
                "Tilt cursor mismatch for ({tx},{ty}) rot={cam_rot} flip=({flip_x},{flip_y}): actual={actual_deg} expected={expected_deg}"
            );
        }
    }

    // 3. Marching ants ~18 Hz quantization
    assert!((GpuSelectionOverlay::ANTS_IDLE_HZ - 18.0).abs() < 1e-4);
    let q0 = GpuSelectionOverlay::quantized_ants_time(0.01);
    let q1 = GpuSelectionOverlay::quantized_ants_time(0.04);
    let q2 = GpuSelectionOverlay::quantized_ants_time(0.06);
    assert_eq!(q0, q1, "Sub-step times inside 1/18s window must quantize identically");
    assert!(q2 > q1, "Crossing 1/18s boundary must advance quantized ants time");

    // 4. Compiled LayerTree / LayerStackPartition caching + ScissorRect::shift
    let mut doc = make_empty_doc("doc-tree-cache", 256, 256);
    doc.layers.push(LayerNode {
        meta: LayerNodeMeta::new_raster("l1", "Layer 1"),
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    doc.active_layer_id = Some("l1".to_string());
    let mut tracker = LayerStackCacheTracker::new();
    let display = CompositorDisplayConfig::default();
    let cam = CameraState::default();
    let _ = tracker.evaluate_cached(&doc, &display, 256, 256, 1.0, &cam);
    let _ = tracker.evaluate_cached(&doc, &display, 256, 256, 1.0, &cam);
    let _ = tracker.evaluate_cached(&doc, &display, 256, 256, 1.0, &cam);
    let (hits, misses) = tracker.tree_cache_stats();
    assert_eq!(misses, 1, "Unchanged topology must compile tree only once");
    assert_eq!(hits, 2, "Repeated unchanged frames must hit compiled tree cache");

    let sc = ScissorRect { x: 20, y: 20, width: 30, height: 30 };
    let shifted = sc.shift(-10, 15, 100, 100);
    assert_eq!(shifted, ScissorRect { x: 10, y: 35, width: 30, height: 30 });
}

/// Wave 2A DX12 GPU Test 1:
/// - Growable Color `GpuTilePool` + In-Flight Slot Protection (zero dropped/overwritten tiles)
/// - Clipped `Folder` & Clipped `FrameFolder` render visibly & clip strictly to base silhouette
/// - Impasto lazy atlas ID bump (`impasto_atlas_id() > 0`), zoom-invariant relief at `zoom*dpr = 8.0`,
///   and accurate `mixGroundColor` honoring blend modes (`Multiply`) + sparse layer masks!
#[test]
fn test_wave2a_dx12_growable_color_atlas_clipped_folders_impasto_and_mix_ground() {
    use crate::document::ImpastoLayerLight;
    use crate::memory::{GpuTileKey, GpuTilePool};
    use crate::natural_paint::NaturalPaintTilePools;
    use crate::tiles::{TileCoord, TileData, TileKind, BYTES_32BIT, BYTES_R16F, TILE_SIZE};
    use std::sync::Arc;

    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(128, 128) else {
        return;
    };

    // --- 1. Growable Color Atlas & In-Flight Slot Protection ---
    {
        let mut small_pool = GpuTilePool::new(renderer.device(), 16 * 256 * 1024);
        assert_eq!(small_pool.capacity(), 16);
        assert_eq!(small_pool.max_grow_capacity(), 16);
        assert!(!small_pool.has_mask_atlas(), "mask atlas must be lazy (0 bytes until used)");
        // Allow growth up to 64 slots so this subtest verifies growable in-flight slot protection.
        small_pool.set_max_grow_capacity_for_test(64);
        small_pool.begin_frame();
        small_pool.begin_frame_in_flight();

        let doc_k = small_pool.intern_doc("grow-doc");
        let lay_k = small_pool.intern_layer("grow-layer");
        let mut keys = Vec::new();
        for i in 0..24i32 {
            // Non-solid unique tile pattern so each tile consumes its own atlas slot
            let mut raw = vec![0u8; BYTES_32BIT];
            raw[0] = (i * 10) as u8;
            raw[1] = 128;
            raw[2] = 200;
            raw[3] = 255;
            raw[4] = 255;
            raw[7] = 255;
            let tile = TileData::from_raw(TileFormat::Color32Bit, TileKind::Raster, raw);
            let key = GpuTileKey {
                doc_id: doc_k,
                layer_id: lay_k,
                lod: 0,
                coord: TileCoord::new(i, 0),
            };
            let slot = small_pool
                .ensure_tile_uploaded_growable(renderer.device(), renderer.queue(), key, &tile, None)
                .expect("growable color upload must succeed");
            small_pool.pin_slot(slot);
            assert!(small_pool.is_slot_in_flight(slot));
            keys.push(key);
        }
        assert!(
            small_pool.color_atlas_grows() > 0,
            "Color atlas must grow when 24 pinned in-flight tiles exceed initial 16-slot cap"
        );
        assert!(small_pool.capacity() >= 24);
        assert_eq!(
            small_pool.color_atlas_evictions(),
            0,
            "Growing color atlas must avoid evicting pinned/in-flight tiles"
        );
        for key in &keys {
            assert!(
                small_pool.get_slot(key).is_some(),
                "Every single in-flight tile {key:?} must remain resident after atlas growth!"
            );
        }
        small_pool.end_frame_in_flight();
        small_pool.unpin_all_pinned();

        // --- 5a. Impasto lazy atlas creation must bump impasto_atlas_id > 0 ---
        let id_before = small_pool.impasto_atlas_id();
        let _ = small_pool.ensure_impasto_atlas_texture(renderer.device());
        let id_after = small_pool.impasto_atlas_id();
        assert!(
            id_after > id_before && id_after > 0,
            "ensure_impasto_atlas_texture must bump impasto_atlas_id on lazy creation (before={id_before}, after={id_after})"
        );
    }

    // --- 2. Clipped Folder & Clipped FrameFolder ---
    {
        let mut doc = make_empty_doc("doc-clipped-folder", 128, 128);
        let mut folder_meta = LayerNodeMeta::new_folder("clip-folder", "Clipped Folder");
        folder_meta.clipped = Some(true);
        let mut child_meta = LayerNodeMeta::new_raster("folder-child", "Blue Child");
        child_meta.parent_id = Some("clip-folder".to_string());
        let base_meta = LayerNodeMeta::new_raster("base", "Base Square");

        doc.layers.push(LayerNode {
            meta: folder_meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.layers.push(LayerNode {
            meta: child_meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.layers.push(LayerNode {
            meta: base_meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });

        fill_layer_rect(&mut doc, "base", RectI32::new(24, 24, 80, 80), [220, 40, 40, 255]);
        fill_layer_rect(
            &mut doc,
            "folder-child",
            RectI32::new(0, 0, 128, 128),
            [0, 120, 255, 255],
        );

        let _ = renderer.sync_document(&mut doc, None);
        let (w, _, rgba) = renderer
            .render_document_flattened(&doc, None, &FlattenOptions::default())
            .expect("flatten clipped folder");
        // Inside base silhouette -> clipped folder blue child MUST be visible!
        let inside = pixel_at(&rgba, w, 64, 64);
        assert!(
            inside[0] < 15 && (inside[1] as i32 - 120).abs() <= 4 && inside[2] > 240 && inside[3] == 255,
            "Clipped folder child must render visibly inside base silhouette, got {inside:?}"
        );
        // Outside base silhouette -> strictly clipped to transparent!
        let outside = pixel_at(&rgba, w, 8, 8);
        assert_eq!(
            outside[3], 0,
            "Clipped folder must be clipped completely outside base silhouette, got {outside:?}"
        );
        renderer.tile_pool_mut().invalidate_document(&doc.id);
    }

    // --- 5b. Accurate `mixGroundColor` (Multiply blend mode + Sparse Layer Mask!) ---
    {
        let mut doc = make_empty_doc("doc-mix-ground", 256, 256);
        let active_meta = LayerNodeMeta::new_raster("active", "Active");
        let mut mult_meta = LayerNodeMeta::new_raster("mult-yellow", "Multiply Yellow");
        mult_meta.blend_mode = BlendMode::Multiply;
        mult_meta.has_mask = true;
        mult_meta.mask_enabled = Some(true);
        let base_meta = LayerNodeMeta::new_raster("base-cyan", "Base Cyan");

        doc.layers.push(LayerNode {
            meta: active_meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.layers.push(LayerNode {
            meta: mult_meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.layers.push(LayerNode {
            meta: base_meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.active_layer_id = Some("active".to_string());

        fill_layer_rect(
            &mut doc,
            "base-cyan",
            RectI32::new(0, 0, 256, 256),
            [0, 255, 255, 255],
        );
        fill_layer_rect(
            &mut doc,
            "mult-yellow",
            RectI32::new(0, 0, 256, 256),
            [255, 255, 0, 255],
        );
        // Mask on `mult-yellow`: left half opaque (255), right half masked out (0)
        if let Some(layer) = doc.layer_mut("mult-yellow") {
            let mut mask_raw = vec![0u8; TILE_SIZE * TILE_SIZE];
            for y in 0..TILE_SIZE {
                for x in 0..128 {
                    mask_raw[y * TILE_SIZE + x] = 255;
                }
            }
            layer.grid.has_mask = true;
            layer.grid.mask_default_value = 0;
            layer.grid.mask_tiles.insert(
                TileCoord::new(0, 0),
                Arc::new(TileData::from_raw(
                    TileFormat::Grayscale8Bit,
                    TileKind::Mask,
                    mask_raw,
                )),
            );
        }

        let active_layer = doc.layer("active").unwrap().clone();
        let mut np_pools = NaturalPaintTilePools::new(renderer.device(), 64);
        let slot = {
            let mut temp_pool = GpuTilePool::new(renderer.device(), 32 * 256 * 1024);
            np_pools
                .ensure_tile_initialized(
                    renderer.device(),
                    renderer.queue(),
                    &mut temp_pool,
                    &doc,
                    &active_layer,
                    TileCoord::new(0, 0),
                    true,
                    None,
                )
                .expect("tile initialized")
        };

        // Readback ground_tex[slot] (256x256 Rgba16Float = 512 KB) to inspect exact GPU pixels!
        let byte_size = (TILE_SIZE * TILE_SIZE * 8) as u64;
        let rb = renderer.device().create_buffer(&wgpu::BufferDescriptor {
            label: Some("test-mix-ground-rb"),
            size: byte_size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut enc = renderer
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        enc.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &np_pools.ground_tex,
                mip_level: 0,
                origin: wgpu::Origin3d { x: 0, y: 0, z: slot },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &rb,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some((TILE_SIZE * 8) as u32),
                    rows_per_image: Some(TILE_SIZE as u32),
                },
            },
            wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: 1,
            },
        );
        renderer.queue().submit(Some(enc.finish()));
        let slice = rb.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        let _ = renderer.device().poll(wgpu::PollType::wait_indefinitely());
        rx.recv().unwrap().unwrap();
        let data = slice.get_mapped_range().unwrap();
        let read_px = |x: usize, y: usize| -> [f32; 4] {
            let off = (y * TILE_SIZE + x) * 8;
            [
                half::f16::from_le_bytes([data[off], data[off + 1]]).to_f32(),
                half::f16::from_le_bytes([data[off + 2], data[off + 3]]).to_f32(),
                half::f16::from_le_bytes([data[off + 4], data[off + 5]]).to_f32(),
                half::f16::from_le_bytes([data[off + 6], data[off + 7]]).to_f32(),
            ]
        };
        // Unmasked left half (32, 32): Cyan (0,1,1) MULTIPLY Yellow (1,1,0) = Pure Green (0,1,0)!
        let left_px = read_px(32, 32);
        assert!(
            left_px[0] < 0.05 && left_px[1] > 0.95 && left_px[2] < 0.05 && left_px[3] > 0.95,
            "mixGroundColor must honor Multiply blend mode (Cyan * Yellow = Green), got {left_px:?}"
        );
        // Masked right half (192, 32): Yellow masked out -> Pure Cyan (0,1,1)!
        let right_px = read_px(192, 32);
        assert!(
            right_px[0] < 0.05 && right_px[1] > 0.95 && right_px[2] > 0.95 && right_px[3] > 0.95,
            "mixGroundColor must honor sparse layer masks (masked right half stays Cyan), got {right_px:?}"
        );
        drop(data);
        rb.unmap();

        // Also verify NaturalPaintTilePools::shrink_if_oversized reclaims idle VRAM cleanly
        np_pools.reset_for_stroke();
        np_pools.configure_cmix_post_pools(renderer.device(), true, true);
        let vram_expanded = np_pools.allocated_vram_bytes();
        assert!(np_pools.shrink_if_oversized(renderer.device(), true));
        let vram_shrunk = np_pools.allocated_vram_bytes();
        assert!(
            vram_shrunk < vram_expanded,
            "shrink_if_oversized must reclaim idle NaturalPaint pool VRAM: expanded={vram_expanded} shrunk={vram_shrunk}"
        );
    }

    // --- 5c. Impasto 3D Relief at zoom*dpr = 8.0 (previously clamped to 4.0!) ---
    {
        let mut doc = make_empty_doc("doc-impasto-hidpi", 128, 128);
        let mut meta = LayerNodeMeta::new_raster("imp", "Impasto");
        meta.impasto_light = Some(ImpastoLayerLight {
            enabled: true,
            depth: 1.4,
            relief_contrast: 1.0,
            light_azimuth: 0.0,
            light_elevation: 35.0,
            gloss: 0.4,
        });
        doc.layers.push(LayerNode {
            meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        fill_layer_rect(&mut doc, "imp", RectI32::new(0, 0, 128, 128), [160, 160, 160, 255]);
        // Paint a thick impasto step edge right across doc center x = 64 (visible inside [56..72] at zoom=4, dpr=2!)
        if let Some(layer) = doc.layer_mut("imp") {
            let mut h_bytes = vec![0u8; BYTES_R16F];
            let peak = half::f16::from_f32(1.5).to_le_bytes();
            for y in 48..80usize {
                for x in 64..80usize {
                    let off = (y * TILE_SIZE + x) * 2;
                    h_bytes[off] = peak[0];
                    h_bytes[off + 1] = peak[1];
                }
            }
            layer.grid.impasto_tiles.insert(
                TileCoord::new(0, 0),
                Arc::new(TileData::from_raw(
                    TileFormat::Height16Float,
                    TileKind::ImpastoHeight,
                    h_bytes,
                )),
            );
        }
        let _ = renderer.sync_document(&mut doc, None);
        let vp = ViewportRect {
            x_px: 0,
            y_px: 0,
            width_px: 128,
            height_px: 128,
            dpr: 2.0,
        };
        let cam = CameraState {
            pan_x: 32.0,
            pan_y: 32.0,
            zoom: 4.0, // zoom * dpr = 8.0!
            ..CameraState::default()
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
        let (_, _, rgba) = renderer.readback_headless_rgba8().unwrap();
        let mut min_v = 255u8;
        let mut max_v = 0u8;
        for px in rgba.as_chunks::<4>().0 {
            min_v = min_v.min(px[0]);
            max_v = max_v.max(px[0]);
        }
        assert!(
            max_v.saturating_sub(min_v) >= 15,
            "Impasto relief at zoom*dpr=8.0 must render distinct highlight/shadow contrast (min={min_v}, max={max_v})"
        );
        renderer.tile_pool_mut().invalidate_document(&doc.id);
    }

    assert_eq!(
        renderer.validation_error_count(),
        0,
        "Zero wgpu validation errors allowed during Wave 2A GPU Test 1"
    );
}

/// Wave 2A DX12 GPU Test 2:
/// - Live `fs_main` Bayer dithering on fractional ramps + pure 0/255 endpoint cleanliness
/// - In-stack `Rgba16Float` tool preview beneath upper `Multiply` layer + Value Check
/// - `DocMaskCache` cross-document `(doc_id, layer_id)` isolation
/// - Zero-alloc `live_merge` bind group cache hits with active selection
/// - Pro GPU brush cursor: hollow 4px small nib at 1x DPR, center dot, direction tick & tether!
#[test]
fn test_wave2a_dx12_dither_in_stack_overlays_caches_and_pro_cursor() {
    use crate::brush::{CspBrushCombineMode, GpuBrushDab, NativeBrushConfig};
    use crate::compositor::targets::{DocMaskCache, DocMaskSig};
    use crate::gpu::CursorProOptions;
    use crate::selection::SparseSelectionMask;
    use crate::types::CursorRotationSource;

    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(128, 128) else {
        return;
    };
    // Present-time Bayer dithering only has sub-8-bit detail to spread with 16F targets
    // (8-bit targets on integrated GPUs / 4K are covered by the 8-bit variant below).
    renderer.force_compositor_target_format(wgpu::TextureFormat::Rgba16Float);

    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 128,
        height_px: 128,
        dpr: 1.0,
    };
    let cam = CameraState {
        pan_x: 64.0,
        pan_y: 64.0,
        zoom: 1.0,
        ..CameraState::default()
    };

    // --- 1. Live `fs_main` Bayer Dithering + Pure 0/255 Endpoint Cleanliness ---
    {
        let mut doc = make_empty_doc("doc-live-dither", 128, 128);
        let mut top = LayerNodeMeta::new_raster("top-half", "Top 50%");
        top.opacity = 0.5;
        let base = LayerNodeMeta::new_raster("base", "Base");
        doc.layers.push(LayerNode {
            meta: top,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.layers.push(LayerNode {
            meta: base,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        // Top strip y=0..24: pure black [0,0,0]; Middle y=24..96: 128 + 0.5*129 = 128.5; Bottom y=96..128: pure white
        fill_layer_rect(&mut doc, "base", RectI32::new(0, 0, 128, 24), [0, 0, 0, 255]);
        fill_layer_rect(&mut doc, "base", RectI32::new(0, 24, 128, 72), [128, 128, 128, 255]);
        fill_layer_rect(&mut doc, "top-half", RectI32::new(0, 24, 128, 72), [129, 129, 129, 255]);
        fill_layer_rect(&mut doc, "base", RectI32::new(0, 96, 128, 32), [255, 255, 255, 255]);
        let _ = renderer.sync_document(&mut doc, None);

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
        let (_, _, rgba) = renderer.readback_headless_rgba8().unwrap();

        // Pure black strip must have ZERO speckle
        for y in 4..20 {
            for x in 16..112 {
                assert_eq!(
                    pixel_at(&rgba, 128, x, y),
                    [0, 0, 0, 255],
                    "Pure black must stay 100% speckle-free under live Bayer dithering at ({x},{y})"
                );
            }
        }
        // Pure white strip must have ZERO speckle
        for y in 100..124 {
            for x in 16..112 {
                assert_eq!(
                    pixel_at(&rgba, 128, x, y),
                    [255, 255, 255, 255],
                    "Pure white must stay 100% speckle-free under live Bayer dithering at ({x},{y})"
                );
            }
        }
        // Fractional 128.5 middle strip must dither cleanly across BOTH 128 and 129!
        let mut count_128 = 0usize;
        let mut count_129 = 0usize;
        for y in 40..56 {
            for x in 40..56 {
                match pixel_at(&rgba, 128, x, y)[0] {
                    128 => count_128 += 1,
                    129 => count_129 += 1,
                    other => panic!("Unexpected dithered level {other} for 128.5 at ({x},{y})"),
                }
            }
        }
        assert!(
            count_128 > 64 && count_129 > 64,
            "Live fs_main Bayer dithering on 128.5 ramp must produce balanced 128/129 mix (c128={count_128}, c129={count_129})"
        );
        renderer.tile_pool_mut().invalidate_document(&doc.id);
    }

    // --- 2. In-Stack `Rgba16Float` Tool Preview under Upper Multiply Layer + Value Check ---
    {
        let mut doc = make_empty_doc("doc-in-stack-overlay", 128, 128);
        let mut top_mult = LayerNodeMeta::new_raster("top-mult", "Top Multiply Red");
        top_mult.blend_mode = BlendMode::Multiply;
        let bottom = LayerNodeMeta::new_raster("bottom", "Bottom Active");
        doc.layers.push(LayerNode {
            meta: top_mult,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.layers.push(LayerNode {
            meta: bottom,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        doc.active_layer_id = Some("bottom".to_string());
        fill_layer_rect(&mut doc, "bottom", RectI32::new(0, 0, 128, 128), [255, 255, 255, 255]);
        fill_layer_rect(&mut doc, "top-mult", RectI32::new(64, 0, 64, 128), [255, 0, 0, 255]);
        let _ = renderer.sync_document(&mut doc, None);

        // Set additive bright Cyan tool preview across full canvas on `bottom`
        let mut cyan_rgba = vec![0u8; 128 * 128 * 4];
        for px in cyan_rgba.as_chunks_mut::<4>().0 {
            px.copy_from_slice(&[0, 255, 255, 255]);
        }
        renderer.set_tool_preview_rgba8(RectI32::new(0, 0, 128, 128), &cyan_rgba, 1.0, None);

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
        let (_, _, rgba) = renderer.readback_headless_rgba8().unwrap();
        let left_px = pixel_at(&rgba, 128, 32, 64);
        let right_px = pixel_at(&rgba, 128, 96, 64);
        assert!(
            left_px[0] < 10 && left_px[1] > 245 && left_px[2] > 245,
            "Uncovered left half of tool preview must be Cyan, got {left_px:?}"
        );
        assert!(
            right_px[0] < 10 && right_px[1] < 10 && right_px[2] < 10,
            "Tool preview beneath Multiply Red upper layer MUST multiply to Black (in-stack!), got {right_px:?}"
        );

        // Value Check enabled -> tool preview must convert to grayscale!
        let vc_display = CompositorDisplayConfig {
            value_check_enabled: true,
            ..CompositorDisplayConfig::default()
        };
        let _ = renderer.render_document_frame(
            &doc,
            None,
            &vc_display,
            &vp,
            &cam,
            &[],
            false,
            false,
            &CursorConfig::default(),
            None,
            true,
        );
        let (_, _, vc_rgba) = renderer.readback_headless_rgba8().unwrap();
        let vc_left = pixel_at(&vc_rgba, 128, 32, 64);
        assert!(
            (vc_left[0] as i32 - vc_left[1] as i32).abs() <= 1
                && (vc_left[1] as i32 - vc_left[2] as i32).abs() <= 1,
            "Value Check must apply to in-stack tool preview (R==G==B), got {vc_left:?}"
        );

        renderer.clear_tool_preview();
        renderer.tile_pool_mut().invalidate_document(&doc.id);
    }

    // --- 3. DocMaskCache Cross-Doc Isolation + live_merge BG Cache Hits + VRAM Accounting ---
    {
        let mut cache = DocMaskCache::new();
        let sig_a = DocMaskSig {
            doc_w: 64,
            doc_h: 64,
            vp_w: 64,
            vp_h: 64,
            camera_sig: 1,
            mask_version: 1,
            mask_default: 255,
            mask_tile_count: 1,
            force_nearest: false,
        };
        let sig_b = DocMaskSig {
            mask_version: 2,
            ..sig_a
        };
        let _ = cache.prepare_render_target(renderer.device(), "doc-a", "layer-1", sig_a);
        let _ = cache.prepare_render_target(renderer.device(), "doc-b", "layer-1", sig_b);
        assert!(cache.get_cached_view("doc-a", "layer-1").is_some());
        assert!(cache.get_cached_view("doc-b", "layer-1").is_some());
        cache.invalidate_document("doc-a");
        assert!(cache.get_cached_view("doc-a", "layer-1").is_none());
        assert!(
            cache.get_cached_view("doc-b", "layer-1").is_some(),
            "Invalidating doc-a must NOT evict doc-b's identical layer-1 mask!"
        );

        // Render 2 live stroke frames with an active selection -> live_merge BG must hit cache!
        let mut sel_doc = make_empty_doc("doc-sel-bg-cache", 128, 128);
        sel_doc.layers.push(LayerNode {
            meta: LayerNodeMeta::new_raster("l1", "Layer 1"),
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        sel_doc.active_layer_id = Some("l1".to_string());
        sel_doc.selection = Some(SparseSelectionMask::new_all(128, 128));
        let _ = renderer.sync_document(&mut sel_doc, None);

        let brush = NativeBrushConfig {
            size: 12.0,
            opacity: 1.0,
            fg_color: [0.1, 0.2, 0.8],
            brush_combine_mode: CspBrushCombineMode::CompareDensity,
            ..Default::default()
        };
        renderer.begin_gpu_stroke(128, 128, false, brush, [0.0, 0.0]);
        let dab1 = GpuBrushDab {
            pos_size: [40.0, 64.0, 6.0, 6.0],
            rot_tip: [1.0, 0.0, 0.0, 0.9],
            color_rgba: [0.1, 0.2, 0.8, 1.0],
            bg_grain: [0.0; 4],
            extra: [1.0, 1.0, 1.0, 0.0],
        };
        let dab2 = GpuBrushDab {
            pos_size: [56.0, 64.0, 6.0, 6.0],
            rot_tip: [1.0, 0.0, 0.0, 0.9],
            color_rgba: [0.1, 0.2, 0.8, 1.0],
            bg_grain: [0.0; 4],
            extra: [1.0, 1.0, 1.0, 0.0],
        };
        let (hits0, misses0) = renderer.live_merge_bg_cache_stats();
        let _ = renderer.stamp_gpu_stroke_dabs(&[dab1], &[]);
        let _ = renderer.render_document_frame_with_brush(
            &sel_doc,
            None,
            &CompositorDisplayConfig::default(),
            &vp,
            &cam,
            &[],
            false,
            true,
            &[],
            Some(DocBounds { min_x: 30, min_y: 54, max_x: 50, max_y: 74 }),
            &CursorConfig::default(),
            None,
            true,
        );
        let _ = renderer.stamp_gpu_stroke_dabs(&[dab2], &[]);
        let _ = renderer.render_document_frame_with_brush(
            &sel_doc,
            None,
            &CompositorDisplayConfig::default(),
            &vp,
            &cam,
            &[],
            false,
            true,
            &[],
            Some(DocBounds { min_x: 46, min_y: 54, max_x: 66, max_y: 74 }),
            &CursorConfig::default(),
            None,
            true,
        );
        let (hits1, misses1) = renderer.live_merge_bg_cache_stats();
        assert!(
            hits1 > hits0 && (misses1 - misses0) == 1,
            "Active-selection live stroke must reuse cached live_merge BG (hits: {hits0}->{hits1}, misses: {misses0}->{misses1})"
        );
        renderer.clear_live_stroke();
        assert!(
            renderer.gpu_pool_stats().used_bytes >= renderer.compositor_vram_bytes(),
            "gpu_pool_stats().used_bytes must include compositor targets VRAM"
        );
        renderer.tile_pool_mut().invalidate_document(&sel_doc.id);
    }

    // --- 4. Pro GPU Brush Cursor: Hollow 4px Nib at 1x DPR + Center Dot + Direction Tick + Tether ---
    {
        let mut doc = make_empty_doc("doc-pro-cursor", 128, 128);
        doc.layers.push(LayerNode {
            meta: LayerNodeMeta::new_raster("bg", "Gray BG"),
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        fill_layer_rect(&mut doc, "bg", RectI32::new(0, 0, 128, 128), [128, 128, 128, 255]);
        let _ = renderer.sync_document(&mut doc, None);

        // (a) Small 4px brush at 1x DPR -> center (64, 64) MUST stay hollow [128,128,128], ring crisp outside!
        let small_cursor = CursorConfig {
            size: 4.0,
            visible: true,
            ..CursorConfig::default()
        };
        renderer.set_cursor_tether(None);
        renderer.set_cursor_pro_options(CursorProOptions::default());
        let _ = renderer.render_document_frame(
            &doc,
            None,
            &CompositorDisplayConfig::default(),
            &vp,
            &cam,
            &[],
            false,
            false,
            &small_cursor,
            Some((64.0, 64.0)),
            false,
        );
        let (_, _, rgba_small) = renderer.readback_headless_rgba8().unwrap();
        let center_small = pixel_at(&rgba_small, 128, 64, 64);
        assert!(
            (center_small[0] as i32 - 128).abs() <= 2,
            "4px brush cursor at 1x DPR MUST stay hollow at center (64,64), got {center_small:?}"
        );
        let mut ring_min = 255u8;
        let mut ring_max = 0u8;
        for dx in 2..=5 {
            let v = pixel_at(&rgba_small, 128, 64 + dx, 64)[0];
            ring_min = ring_min.min(v);
            ring_max = ring_max.max(v);
        }
        assert!(
            ring_min < 80 && ring_max > 175,
            "4px brush cursor must draw crisp dark core + bright halo outside rim (min={ring_min}, max={ring_max})"
        );

        // (b) Large 32px rotating circular brush + center dot + direction tick + Pull-String tether!
        let large_cursor = CursorConfig {
            size: 32.0,
            visible: true,
            rotation_source: CursorRotationSource::Direction,
            ..CursorConfig::default()
        };
        renderer.set_cursor_dynamic_angle(0.0);
        renderer.set_cursor_pro_options(CursorProOptions {
            show_center_dot: true,
            show_crosshair: false,
            show_direction_tick: Some(true),
            center_dot_min_radius_css: 8.0,
        });
        renderer.set_cursor_tether(Some((20.5, 64.5)));
        let _ = renderer.render_document_frame(
            &doc,
            None,
            &CompositorDisplayConfig::default(),
            &vp,
            &cam,
            &[],
            false,
            false,
            &large_cursor,
            Some((64.5, 64.5)),
            false,
        );
        let (_, _, rgba_pro) = renderer.readback_headless_rgba8().unwrap();
        // Center dot at (64, 64) must darken mid-gray
        let center_dot = pixel_at(&rgba_pro, 128, 64, 64);
        assert!(
            center_dot[0] < 80,
            "32px cursor with show_center_dot=true must render crisp center dot at (64,64), got {center_dot:?}"
        );
        // Direction tick at angle=0° extends right of rim (radius=16 -> x=81..86, y=64)
        let mut tick_hit = false;
        for x in 82..=86 {
            if pixel_at(&rgba_pro, 128, x, 64)[0] < 90 {
                tick_hit = true;
            }
        }
        assert!(
            tick_hit,
            "Rotating cursor must render visible radial direction tick outside right rim"
        );
        // Pull-String tether line at (36, 64) (strictly outside 32px cursor ring [48..80]!)
        let tether_px = pixel_at(&rgba_pro, 128, 36, 64);
        assert!(
            (tether_px[0] as i32 - 128).abs() > 30,
            "Pull-String tether line must render cleanly outside cursor bounds at (36,64), got {tether_px:?}"
        );

        // (c) Horizontal flip (`flip_x = true`): dragging RIGHT sends canvas angle 180°, so the
        //     direction tick MUST still render on the RIGHT side (`x = 82..86`), NOT flipped left!
        renderer.set_cursor_tether(None);
        renderer.set_cursor_dynamic_angle(180.0);
        let flipped_cam = CameraState {
            pan_x: 64.0,
            pan_y: 64.0,
            zoom: 1.0,
            flip_x: true,
            ..CameraState::default()
        };
        let _ = renderer.render_document_frame(
            &doc,
            None,
            &CompositorDisplayConfig::default(),
            &vp,
            &flipped_cam,
            &[],
            false,
            false,
            &large_cursor,
            Some((64.5, 64.5)),
            false,
        );
        let (_, _, rgba_flipped) = renderer.readback_headless_rgba8().unwrap();
        let right_tick_hit = (82..=86).any(|x| pixel_at(&rgba_flipped, 128, x, 64)[0] < 90);
        let left_tick_hit = (42..=46).any(|x| pixel_at(&rgba_flipped, 128, x, 64)[0] < 90);
        assert!(
            right_tick_hit && !left_tick_hit,
            "Under flip_x=true with rightward drag (180° doc angle), direction tick must point RIGHT (right={right_tick_hit}, left={left_tick_hit})"
        );

        // (d) Fast Path A hover frame must clear tile_pool in-flight generation (no leaked protection!)
        let _ = renderer.render_document_frame(
            &doc,
            None,
            &CompositorDisplayConfig::default(),
            &vp,
            &flipped_cam,
            &[],
            false,
            false,
            &large_cursor,
            Some((68.5, 64.5)),
            false,
        );
        let any_in_flight = (0..renderer.tile_pool().capacity())
            .any(|s| renderer.tile_pool().is_slot_in_flight(s));
        assert!(
            !any_in_flight,
            "Fast Path A hover early return must end_frame_in_flight so no slots leak in-flight status"
        );

        renderer.tile_pool_mut().invalidate_document(&doc.id);
    }

    assert_eq!(
        renderer.validation_error_count(),
        0,
        "Zero wgpu validation errors allowed during Wave 2A GPU Test 2"
    );
}

#[test]
fn test_multilayer_lod3_prepare_does_not_lock_temp_tiles_or_evict_layers() {
    use crate::tiles::BYTES_32BIT;
    use crate::{GpuTilePool, TileCoord, TileData, TileKind, WgpuCompositor, TILE_SIZE};
    use std::sync::Arc;

    let _dx12_guard = crate::lock_dx12_test();
    let Some(renderer) = try_headless_renderer(256, 256) else {
        return;
    };

    // 2048x2048 doc (8x8 = 64 LOD-0 tiles per layer, 1 LOD-3 tile per layer) with 6 distinct layers:
    // 6 * 64 = 384 unique LOD-0 tiles -> exceeds a 64-slot pool if temp LOD 0..2 tiles stay locked!
    let mut doc = make_empty_doc("doc-lod3-multilayer", 2048, 2048);
    let colors: [[u8; 4]; 6] = [
        [220, 40, 40, 255],
        [40, 200, 40, 255],
        [40, 80, 230, 255],
        [220, 180, 30, 255],
        [180, 40, 200, 255],
        [30, 200, 200, 255],
    ];
    for (li, &col) in colors.iter().enumerate() {
        let lid = format!("layer-{li}");
        let mut meta = LayerNodeMeta::new_raster(&lid, format!("Layer {li}"));
        meta.visible = true;
        let mut grid = SparseLayerGrid::new(TileFormat::Color32Bit);
        // Put non-solid tiles in a horizontal band unique to each layer so every layer must render
        // visibly AND every tile is non-solid (forces real LOD 0 -> 1 -> 2 -> 3 mipmap compute).
        for ty in 0..8i32 {
            for tx in 0..8i32 {
                let mut rgba = vec![0u8; BYTES_32BIT];
                // Fill the layer's dedicated vertical slice (x in li*300 .. (li+1)*300)
                // plus a tiny varied pixel so the tile never compacts to SolidColor.
                let base_x = tx * TILE_SIZE as i32;
                let band_x0 = (li as i32) * 320;
                let band_x1 = band_x0 + 280;
                for y in 0..TILE_SIZE {
                    for x in 0..TILE_SIZE {
                        let gx = base_x + x as i32;
                        let off = (y * TILE_SIZE + x) * 4;
                        if gx >= band_x0 && gx < band_x1 {
                            rgba[off] = col[0];
                            rgba[off + 1] = col[1];
                            rgba[off + 2] = col[2];
                            rgba[off + 3] = 255;
                        } else if x == 0 && y == 0 {
                            rgba[off] = (tx * 17 + ty * 31) as u8;
                            rgba[off + 3] = 2;
                        }
                    }
                }
                grid.set_tile(
                    TileCoord::new(tx, ty),
                    Arc::new(TileData::from_raw(
                        TileFormat::Color32Bit,
                        TileKind::Raster,
                        rgba,
                    )),
                );
            }
        }
        doc.layers.push(LayerNode { meta, grid });
    }

    // Tight 64-slot pool: 384 temp LOD-0 tiles >> 64 slots, but only 6 final LOD-3 tiles << 64 slots!
    let mut small_pool = GpuTilePool::new(renderer.device(), 64 * 256 * 1024);
    assert_eq!(small_pool.capacity(), 64);

    let cam = CameraState {
        pan_x: 128.0,
        pan_y: 128.0,
        zoom: 0.11, // LOD 3 (matches View Fit 11%!)
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    };
    let out_tex = renderer.device().create_texture(&wgpu::TextureDescriptor {
        label: Some("lod3-test-out"),
        size: wgpu::Extent3d {
            width: 256,
            height: 256,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Bgra8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let out_view = out_tex.create_view(&wgpu::TextureViewDescriptor::default());
    let mut comp = WgpuCompositor::new(
        renderer.device(),
        renderer.queue(),
        wgpu::TextureFormat::Bgra8Unorm,
        256,
        256,
    );
    let display = CompositorDisplayConfig::default();

    // Frame 1: builds LOD-3 tiles for all 6 layers inside the 64-slot pool
    {
        let mut enc = renderer
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        comp.encode_viewport_frame_full(
            renderer.device(),
            renderer.queue(),
            &mut enc,
            &mut small_pool,
            &doc,
            None,
            &display,
            &cam,
            256,
            256,
            1.0,
            &[],
            false,
            false,
            None,
            None,
            &out_view,
        );
        renderer.queue().submit(Some(enc.finish()));
    }
    let _ = renderer.device().poll(wgpu::PollType::wait_indefinitely());

    // All 6 layers' LOD-3 tiles MUST remain resident (NOT evicted by later layers!)
    for li in 0..6 {
        let key = small_pool
            .try_make_key(&doc.id, &format!("layer-{li}"), 3, TileCoord::new(0, 0))
            .expect("layer key interned");
        assert!(
            small_pool.get_slot(&key).is_some(),
            "Layer {li} LOD-3 tile was evicted during multi-layer prepare!"
        );
    }
    assert_eq!(
        small_pool.color_atlas_grows(),
        0,
        "Throwaway LOD 0..2 mipmap scratch tiles should chunk inside the existing pool without growing VRAM!"
    );

    // Frame 2 (slightly panned): all 6 LOD-3 tiles are already resident -> ZERO new mipmaps!
    let mips_before = small_pool.stats().mipmaps_generated;
    let cam2 = CameraState {
        pan_x: 130.0,
        ..cam
    };
    {
        let mut enc = renderer
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        comp.encode_viewport_frame_full(
            renderer.device(),
            renderer.queue(),
            &mut enc,
            &mut small_pool,
            &doc,
            None,
            &display,
            &cam2,
            256,
            256,
            1.0,
            &[],
            false,
            false,
            None,
            None,
            &out_view,
        );
        renderer.queue().submit(Some(enc.finish()));
    }
    let _ = renderer.device().poll(wgpu::PollType::wait_indefinitely());

    assert_eq!(
        small_pool.stats().mipmaps_generated,
        mips_before,
        "Second frame at LOD 3 must reuse resident LOD-3 tiles with zero mipmap thrashing!"
    );
}

#[test]
fn test_gpu_renderer_unlocks_full_texture_array_layers() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(renderer) = try_headless_renderer(64, 64) else {
        return;
    };
    let max_layers = renderer.device().limits().max_texture_array_layers;
    assert!(
        max_layers >= 2048,
        "DX12 device must request adapter max_texture_array_layers (>= 2048), not WebGPU default 256 (got {max_layers})"
    );
    let pool = crate::memory::GpuTilePool::new(renderer.device(), 512 * 1024 * 1024);
    assert_eq!(
        pool.capacity(),
        64,
        "512 MB GpuTilePool should start small (64 slots = 16 MiB) instead of committing 512 MiB upfront"
    );
    assert!(
        pool.max_grow_capacity() >= 1024,
        "512 MB GpuTilePool should allow growing up to >= 1024 slots on DX12 (got {})",
        pool.max_grow_capacity()
    );
    assert!(
        !pool.has_mask_atlas() && !pool.has_impasto_atlas(),
        "Mask and impasto atlases must be lazy (0 bytes until first use)"
    );
}

#[test]
fn test_phase1_vram_pool_bounded_growth_lazy_mask_shrink_and_in_place_budget() {
    use crate::memory::{GpuTileKey, GpuTilePool};
    use crate::tiles::{TileCoord, TileData, TileKind, BYTES_32BIT, TILE_SIZE};

    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(128, 128) else {
        return;
    };

    // 1. Strict budget cap (no 1024 MiB floor!) + smooth fixed-step growth (+64)
    let mut pool = GpuTilePool::new(renderer.device(), 64 * 1024 * 1024); // 256 slots of 256 KiB
    assert_eq!(pool.capacity(), 64);
    assert_eq!(pool.max_grow_capacity(), 256);
    assert!(!pool.has_mask_atlas());
    assert_eq!(pool.stats().capacity_bytes, 64 * 256 * 1024);

    let doc_k = pool.intern_doc("p1-doc");
    let lay_k = pool.intern_layer("p1-layer");
    for i in 0..80i32 {
        let mut raw = vec![0u8; BYTES_32BIT];
        raw[0] = (i & 255) as u8;
        raw[1] = 200;
        raw[3] = 255;
        raw[4] = 255;
        raw[7] = 255;
        let tile = TileData::from_raw(TileFormat::Color32Bit, TileKind::Raster, raw);
        let key = GpuTileKey {
            doc_id: doc_k,
            layer_id: lay_k,
            lod: 0,
            coord: TileCoord::new(i, 0),
        };
        let _ = pool
            .ensure_tile_uploaded_growable(renderer.device(), renderer.queue(), key, &tile, None)
            .expect("upload color tile");
    }
    assert_eq!(
        pool.capacity(),
        128,
        "Pool should grow in fixed +64 step from 64 -> 128 (got {})",
        pool.capacity()
    );
    assert!(pool.capacity() <= pool.max_grow_capacity());

    // 2. Lazy mask atlas allocation bumps atlas_id and works cleanly
    let id_before_mask = pool.atlas_id();
    let mask_tile = TileData::from_raw(
        TileFormat::Grayscale8Bit,
        TileKind::Mask,
        vec![128u8; TILE_SIZE * TILE_SIZE],
    );
    let mkey = GpuTileKey {
        doc_id: doc_k,
        layer_id: lay_k,
        lod: 0,
        coord: TileCoord::new(0, 0),
    };
    let _ = pool
        .ensure_mask_uploaded(renderer.device(), renderer.queue(), mkey, &mask_tile, None)
        .expect("lazy mask upload");
    assert!(pool.has_mask_atlas());
    assert!(
        pool.atlas_id() > id_before_mask,
        "Lazy mask atlas creation must bump atlas_id so compositor rebinds away from 1x1 dummy"
    );

    // 3. Invalidate document + shrink back to initial 64 slots and drop empty lazy mask atlas
    pool.invalidate_document("p1-doc");
    assert!(pool.needs_idle_shrink(0));
    assert!(pool.shrink_if_idle(renderer.device(), 0));
    assert_eq!(pool.capacity(), 64);
    assert!(!pool.has_mask_atlas());

    // 4. GpuRenderer::set_vram_budget updates in-place when fitting (zero reallocation / same atlas_id)
    let id_before_budget = renderer.tile_pool().atlas_id();
    renderer.set_vram_budget(1024 * 1024 * 1024);
    assert_eq!(
        renderer.tile_pool().atlas_id(),
        id_before_budget,
        "Budget increase on small-start pool must update max_grow_capacity in-place without reallocation"
    );
    // A software adapter (WARP / lavapipe) keeps its 64 MiB cap however high the budget goes.
    if renderer.is_software_adapter() {
        let cap_slots = crate::gpu::SOFTWARE_ADAPTER_VRAM_CAP_BYTES
            / crate::memory::gpu_pool::ATLAS_SLOT_BYTES as u64;
        assert!(u64::from(renderer.tile_pool().max_grow_capacity()) <= cap_slots);
    } else {
        assert!(renderer.tile_pool().max_grow_capacity() >= 1024);
    }

    // 5. GpuRenderer::set_vram_budget shrinks cleanly below allocated capacity AND preserves mipmap_pipeline
    {
        let (bgl, cell) = renderer.tile_pool().mipmap_prewarm_handles();
        let _ = cell.get_or_init(|| GpuTilePool::compile_mipmap_pipeline(renderer.device(), &bgl));
    }
    let dev = renderer.device().clone();
    let q = renderer.queue().clone();
    {
        let rpool = renderer.tile_pool_mut();
        let d = rpool.intern_doc("shrink-budget-doc");
        let l = rpool.intern_layer("shrink-budget-layer");
        for i in 0..80i32 {
            let mut raw = vec![0u8; BYTES_32BIT];
            raw[0] = (i & 255) as u8;
            raw[1] = 150;
            raw[3] = 255;
            raw[4] = 255;
            raw[7] = 255;
            let tile = TileData::from_raw(TileFormat::Color32Bit, TileKind::Raster, raw);
            let _ = rpool
                .ensure_tile_uploaded_growable(
                    &dev,
                    &q,
                    GpuTileKey {
                        doc_id: d,
                        layer_id: l,
                        lod: 0,
                        coord: TileCoord::new(i, 0),
                    },
                    &tile,
                    None,
                )
                .expect("grow renderer tile pool");
        }
        assert!(rpool.capacity() >= 128);
    }
    let id_before_shrink = renderer.tile_pool().atlas_id();
    renderer.set_vram_budget(16 * 1024 * 1024); // 64 slots < 128 allocated -> forces drop-before-alloc shrink
    assert!(
        renderer.tile_pool().capacity() <= 64,
        "Shrinking VRAM budget below allocated capacity must reduce pool capacity (got {})",
        renderer.tile_pool().capacity()
    );
    assert!(
        renderer.tile_pool().atlas_id() > id_before_shrink,
        "Shrinking pool must allocate fresh atlas_id"
    );
    assert!(
        renderer.tile_pool().mipmap_prewarm_handles().1.get().is_some(),
        "set_vram_budget shrink must preserve the already-compiled mipmap compute pipeline"
    );

    // 6. GpuRenderer::invalidate_document cleans up tiles + compositor cleanly
    renderer.invalidate_document("p1-doc", true);
    assert_eq!(renderer.validation_error_count(), 0);
}

#[test]
fn test_rotated_obb_tile_culling_rejects_offscreen_corners_and_keeps_visible() {
    use crate::compositor::stack_cache::tile_intersects_viewport;

    let doc_w = 4096u32;
    let doc_h = 4096u32;
    let vp_w = 1200.0f32;
    let vp_h = 800.0f32;
    let cam = CameraState {
        pan_x: vp_w * 0.5,
        pan_y: vp_h * 0.5,
        zoom: 1.0,
        rotation: 45.0,
        flip_x: false,
        flip_y: false,
    };

    let frustum = calculate_visible_doc_bounds(vp_w, vp_h, &cam, doc_w, doc_h);
    let span = crate::tiles::TILE_SIZE as i32;
    let min_tx = frustum.min_x.div_euclid(span);
    let max_tx = (frustum.max_x - 1).div_euclid(span);
    let min_ty = frustum.min_y.div_euclid(span);
    let max_ty = (frustum.max_y - 1).div_euclid(span);

    let mut aabb_count = 0usize;
    let mut obb_count = 0usize;
    let pad_css = 4.0 + cam.zoom;

    for ty in min_ty..=max_ty {
        for tx in min_tx..=max_tx {
            aabb_count += 1;
            let x0 = (tx * span) as f32;
            let y0 = (ty * span) as f32;
            let kept = tile_intersects_viewport(
                x0,
                y0,
                span as f32,
                doc_w,
                doc_h,
                vp_w,
                vp_h,
                &cam,
                pad_css,
            );
            if kept {
                obb_count += 1;
            } else {
                // Verify ZERO false negatives: sample a 5x5 grid inside the rejected tile
                // and assert every sample projects strictly outside [0..vp_w, 0..vp_h].
                for sy_i in 0..=4 {
                    for sx_i in 0..=4 {
                        let dx = x0 + (sx_i as f32 / 4.0) * span as f32;
                        let dy = y0 + (sy_i as f32 / 4.0) * span as f32;
                        let (vx, vy) =
                            crate::camera::doc_to_viewport_css(dx, dy, doc_w as f32, doc_h as f32, &cam);
                        assert!(
                            vx < 0.0 || vx > vp_w || vy < 0.0 || vy > vp_h,
                            "Rejected tile ({tx},{ty}) had visible sample ({dx},{dy}) -> screen ({vx},{vy})!"
                        );
                    }
                }
            }
        }
    }

    assert!(
        obb_count * 5 <= aabb_count * 4,
        "45-deg rotated OBB culling must reject >=20% of offscreen AABB corner tiles (aabb={aabb_count}, obb={obb_count})"
    );
}

#[test]
fn test_rotated_zoomed_in_zero_drop_chunked_tile_fallback() {
    use crate::compositor::WgpuCompositor;
    use crate::memory::GpuTilePool;
    use crate::tiles::{TileCoord, TileData, TileKind, TILE_SIZE};
    use std::sync::Arc;

    let _dx12_guard = crate::lock_dx12_test();
    let Some(renderer) = try_headless_renderer(512, 512) else {
        return;
    };

    // 1536x1536 = 6x6 = 36 distinct non-solid tiles per layer across 2 layers (72 distinct tiles total).
    let mut doc = Document::new_blank(
        "rotated-zero-drop",
        "rotated-zero-drop",
        CanvasDimensions {
            width: 1536,
            height: 1536,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "transparent",
        60.0,
        50,
    );
    doc.layers.clear();
    // doc.layers is top-to-bottom: layer-0 (top, 50% teal) over layer-1 (bottom, 100% crimson).
    for li in 0..2u8 {
        let mut meta = LayerNodeMeta::new_raster(format!("layer-{li}"), format!("Layer {li}"));
        meta.visible = true;
        meta.opacity = if li == 0 { 0.5 } else { 1.0 };
        let mut grid = SparseLayerGrid::new(TileFormat::Color32Bit);
        for ty in 0..6i32 {
            for tx in 0..6i32 {
                let mut raw = vec![0u8; TILE_SIZE * TILE_SIZE * 4];
                for px in raw.chunks_exact_mut(4) {
                    if li == 0 {
                        px.copy_from_slice(&[40, 120, 180, 255]);
                    } else {
                        px.copy_from_slice(&[140, 40, 60, 255]);
                    }
                }
                // Vary pixel 0 slightly (+1..+4) so each tile is non-solid and occupies its own unique VRAM slot.
                raw[0] = raw[0].saturating_add(1 + ((tx + ty * 6 + li as i32) & 3) as u8);
                grid.tiles.insert(
                    TileCoord::new(tx, ty),
                    Arc::new(TileData::from_raw_auto_compact(
                        TileFormat::Color32Bit,
                        TileKind::Raster,
                        raw,
                    )),
                );
            }
        }
        doc.layers.push(LayerNode { meta, grid });
    }

    // Force a tiny 16-slot pool capped at 16 slots so 72 visible tiles MUST trigger chunked fallback!
    let mut tight_pool = GpuTilePool::new(renderer.device(), 16 * 256 * 1024);
    tight_pool.set_max_grow_capacity_for_test(16);
    assert_eq!(tight_pool.capacity(), 16);

    // Zoomed in to LOD 0 (zoom=0.6 > 0.5) and rotated 28 deg while moving (direct single-pass path).
    // At zoom=0.6, the 512x512 viewport sees ~853x853 rotated doc px centered at (768, 768),
    // which lies strictly inside the 1536x1536 document (diagonal radius ~603 < 768).
    let cam = CameraState {
        pan_x: 256.0,
        pan_y: 256.0,
        zoom: 0.6,
        rotation: 28.0,
        flip_x: false,
        flip_y: false,
    };

    let out_w = 512u32;
    let out_h = 512u32;
    let out_tex = renderer.device().create_texture(&wgpu::TextureDescriptor {
        label: Some("rotated-zero-drop-out"),
        size: wgpu::Extent3d {
            width: out_w,
            height: out_h,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Bgra8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let out_view = out_tex.create_view(&wgpu::TextureViewDescriptor::default());
    let mut comp = WgpuCompositor::new(
        renderer.device(),
        renderer.queue(),
        wgpu::TextureFormat::Bgra8Unorm,
        out_w,
        out_h,
    );
    let display = CompositorDisplayConfig {
        show_checkerboard: false,
        matte_color: [1.0, 1.0, 1.0, 1.0],
        ..Default::default()
    };

    {
        let mut enc = renderer
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        comp.encode_viewport_frame_full(
            renderer.device(),
            renderer.queue(),
            &mut enc,
            &mut tight_pool,
            &doc,
            None,
            &display,
            &cam,
            out_w,
            out_h,
            1.0,
            &[],
            true, // is_camera_moving = true (matches live Shift+Space rotation)
            false,
            None,
            None,
            &out_view,
        );
        renderer.queue().submit(Some(enc.finish()));
    }

    // Read back BGRA8 pixels and assert ZERO white missing-tile holes anywhere in the viewport!
    let bpr = out_w * 4;
    let staging = renderer.device().create_buffer(&wgpu::BufferDescriptor {
        label: Some("rotated-zero-drop-staging"),
        size: (bpr * out_h) as u64,
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    {
        let mut enc = renderer
            .device()
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        enc.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &out_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(bpr),
                    rows_per_image: Some(out_h),
                },
            },
            wgpu::Extent3d {
                width: out_w,
                height: out_h,
                depth_or_array_layers: 1,
            },
        );
        renderer.queue().submit(Some(enc.finish()));
    }
    let slice = staging.slice(..);
    slice.map_async(wgpu::MapMode::Read, |_| {});
    let _ = renderer.device().poll(wgpu::PollType::wait_indefinitely());
    let data = slice.get_mapped_range().expect("map range");

    // Expected composited color: layer0=[140,40,60] + 0.5*layer1=[40,120,180] => RGB ~ [90, 80, 120]
    // Stored as BGRA8: B~120, G~80, R~90. Missing tile would show white matte [255,255,255] or only 1 layer!
    let mut bad_pixels = 0usize;
    let mut first_bad = None;
    for y in 0..out_h as usize {
        for x in 0..out_w as usize {
            let o = (y * out_w as usize + x) * 4;
            let (b, g, r) = (data[o], data[o + 1], data[o + 2]);
            let ok = (r as i32 - 90).abs() <= 20
                && (g as i32 - 80).abs() <= 20
                && (b as i32 - 120).abs() <= 20;
            if !ok {
                bad_pixels += 1;
                if first_bad.is_none() {
                    first_bad = Some((x, y, [r, g, b]));
                }
            }
        }
    }
    drop(data);
    staging.unmap();

    assert_eq!(
        bad_pixels, 0,
        "Chunked fallback must render 100% of visible rotated tiles with ZERO white holes or dropped layers (bad_pixels={bad_pixels}, first_bad={first_bad:?})"
    );
}

#[test]
fn test_gpu_onion_skin_placement_light_strokes_and_background_active() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(256, 256) else {
        return;
    };

    let mut doc = make_empty_doc("doc-onion-fixes", 256, 256);
    let mut upper_tint = LayerNodeMeta::new_raster("upper", "Upper Tint");
    upper_tint.blend_mode = BlendMode::Multiply;
    let cel_1 = LayerNodeMeta::new_raster("cel-1", "Cel Frame 1");
    let bg = LayerNodeMeta::new_raster("layer-bg-doc-onion-fixes", "Background");

    for m in [upper_tint, cel_1, bg] {
        doc.layers.push(LayerNode {
            meta: m,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
    }

    // White opaque Background, dark ink at (20..60), bright white stroke at (80..120),
    // and subtle upper multiply blue-ish wash covering right half (128..256).
    fill_layer_rect(&mut doc, "layer-bg-doc-onion-fixes", RectI32::new(0, 0, 256, 256), [255, 255, 255, 255]);
    fill_layer_rect(&mut doc, "cel-1", RectI32::new(20, 20, 40, 40), [0, 0, 0, 255]);
    fill_layer_rect(&mut doc, "cel-1", RectI32::new(80, 20, 40, 40), [255, 255, 255, 255]);
    fill_layer_rect(&mut doc, "cel-1", RectI32::new(150, 20, 40, 40), [0, 0, 0, 255]);
    fill_layer_rect(&mut doc, "upper", RectI32::new(128, 0, 128, 256), [255, 128, 128, 255]);

    let vp = ViewportRect { x_px: 0, y_px: 0, width_px: 256, height_px: 256, dpr: 1.0 };
    let cam = CameraState { pan_x: 128.0, pan_y: 128.0, zoom: 1.0, ..Default::default() };

    // Case 1: Active layer is Background (previously onion skins drew BEHIND Background and vanished!)
    doc.active_layer_id = Some("layer-bg-doc-onion-fixes".into());
    for caching in [true, false] {
        let mut display = CompositorDisplayConfig {
            show_checkerboard: false,
            layer_stack_caching: caching,
            ..Default::default()
        };
        display.cel_visibility_overrides.insert("cel-1".into(), false);
        display.onion_skin_frames.push(OnionSkinFrame {
            layer_id: "cel-1".into(),
            tint: [0.0, 0.8, 0.9],
            opacity: 0.6,
        });
        renderer.invalidate_compositor_cache();
        renderer.render_document_frame(&doc, None, &display, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
        let (w, _, rgba) = renderer.readback_headless_rgba8().unwrap();

        let dark_px = pixel_at(&rgba, w, 40, 40);
        assert!(
            dark_px[1] > dark_px[0] + 40 && dark_px[2] > dark_px[0] + 40,
            "caching={caching}: Onion skin over active Background must stay visible in cyan! got {dark_px:?}"
        );
        // Bright white stroke on cel-1 must ALSO remain tinted instead of disappearing into white!
        let light_px = pixel_at(&rgba, w, 100, 40);
        assert!(
            light_px[2] > light_px[0] + 15 && light_px[0] < 245,
            "caching={caching}: Light/white strokes on onion skin must remain visibly tinted! got {light_px:?}"
        );
    }

    // Case 2: Empty frame (active layer is hidden cel-1 -> active_unit is None)
    // Onion skin must still render ABOVE Background AND BELOW `upper` Multiply overlay!
    doc.active_layer_id = Some("cel-1".into());
    for caching in [true, false] {
        let mut display = CompositorDisplayConfig {
            show_checkerboard: false,
            layer_stack_caching: caching,
            ..Default::default()
        };
        display.cel_visibility_overrides.insert("cel-1".into(), false);
        display.onion_skin_frames.push(OnionSkinFrame {
            layer_id: "cel-1".into(),
            tint: [0.0, 0.8, 0.9],
            opacity: 0.6,
        });
        renderer.invalidate_compositor_cache();
        renderer.render_document_frame(&doc, None, &display, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
        let (w, _, rgba) = renderer.readback_headless_rgba8().unwrap();

        let left_px = pixel_at(&rgba, w, 40, 40);
        let under_upper_px = pixel_at(&rgba, w, 170, 40);
        assert!(
            left_px[1] > left_px[0] + 40,
            "caching={caching}: Empty frame must still render cyan onion skin over Background! got {left_px:?}"
        );
        // Under red-ish Multiply (255,128,128), green/blue channels are halved compared to un-multiplied left_px!
        assert!(
            under_upper_px[1] + 20 < left_px[1],
            "caching={caching}: Empty frame onion skin must sit BELOW upper Multiply layer (left={left_px:?}, right={under_upper_px:?})"
        );
    }
}

#[test]
fn test_canvas_texture_overlay_gpu_and_layer_invisibility() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(256, 256) else {
        return;
    };

    let tex_linen = crate::CanvasTextureConfig {
        texture_id: "linen-canvas".to_string(),
        strength: 0.65,
        scale: 1.0,
    };
    let mut doc = Document::new_blank_with_texture(
        "doc-canvas-tex",
        "Textured Canvas",
        CanvasDimensions {
            width: 256,
            height: 256,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        Some(tex_linen.clone()),
        20,
    );

    // 1. Canvas texture must NOT appear as a layer in the layer stack (invisible in Layers panel)
    assert_eq!(doc.layers.len(), 2, "Only Layer 1 and Background should exist");
    assert_eq!(doc.layers[0].meta.name, "Layer 1");
    assert_eq!(doc.layers[1].meta.name, "Background");
    assert_eq!(doc.canvas_texture, Some(tex_linen));

    // Underlying Background layer itself must remain plain flat white (#ffffff)
    let bg_raw = doc.layers[1]
        .grid
        .read_rgba8_rect(RectI32::new(0, 0, 16, 16), false, None)
        .unwrap();
    assert!(
        bg_raw.chunks_exact(4).all(|px| px == [255, 255, 255, 255]),
        "Underlying Background layer must stay pure white"
    );

    // Paint a solid red midtone rectangle on Layer 1
    let top_id = doc.layers[0].meta.id.clone();
    fill_layer_rect(&mut doc, &top_id, RectI32::new(64, 64, 128, 128), [180, 90, 60, 255]);

    // 2. Render flattened (PNG straight-alpha mode) & live DX12 viewport
    let (w, _, flat_linen) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();

    // Check white background region (outside the red rect) has visible canvas weave variation
    let mut white_min = 255u8;
    let mut white_max = 0u8;
    for y in 4..48u32 {
        for x in 4..48u32 {
            let px = pixel_at(&flat_linen, w, x, y);
            assert_eq!(px[3], 255);
            white_min = white_min.min(px[0]);
            white_max = white_max.max(px[0]);
        }
    }
    assert!(
        white_max >= 245 && white_min <= 232 && (white_max - white_min) >= 12,
        "White background must visibly show linen canvas texture (min={white_min}, max={white_max})"
    );

    // Check painted midtone stroke on Layer 1 ALSO receives the texture overlay on top!
    let mut stroke_min = 255u8;
    let mut stroke_max = 0u8;
    for y in 80..124u32 {
        for x in 80..124u32 {
            let px = pixel_at(&flat_linen, w, x, y);
            stroke_min = stroke_min.min(px[0]);
            stroke_max = stroke_max.max(px[0]);
        }
    }
    assert!(
        (stroke_max - stroke_min) >= 12,
        "Painted Layer 1 pixels must receive top canvas texture overlay (min={stroke_min}, max={stroke_max})"
    );

    // Check live DX12 viewport rendering also renders the texture overlay on Fast Path & full path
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
        zoom: 1.0,
        ..Default::default()
    };
    let display = CompositorDisplayConfig {
        show_checkerboard: false,
        layer_stack_caching: true,
        ..Default::default()
    };
    renderer.render_document_frame(
        &doc,
        None,
        &display,
        &vp,
        &cam,
        &[],
        false,
        false,
        &CursorConfig::default(),
        None,
        true,
    );
    let (vw, _, vp_linen) = renderer.readback_headless_rgba8().unwrap();
    let mut vp_min = 255u8;
    let mut vp_max = 0u8;
    for y in 4..48u32 {
        for x in 4..48u32 {
            let px = pixel_at(&vp_linen, vw, x, y);
            vp_min = vp_min.min(px[0]);
            vp_max = vp_max.max(px[0]);
        }
    }
    assert!(
        (vp_max - vp_min) >= 12,
        "Live DX12 viewport must display canvas texture over white background (min={vp_min}, max={vp_max})"
    );

    // 3. Single-layer GPU thumbnail must NOT bake the document canvas texture overlay
    let bg_id = doc.layers[1].meta.id.clone();
    let (_, _, bg_thumb) = renderer
        .render_layer_thumbnail_gpu(&doc, &bg_id, None, 64)
        .unwrap();
    assert!(
        bg_thumb.chunks_exact(4).all(|px| px == [255, 255, 255, 255]),
        "Individual layer thumbnail must stay pure white without canvas texture overlay"
    );

    // 4. Changing texture to cold-press-watercolor must visibly change pixels
    doc.set_canvas_texture(
        Some(crate::CanvasTextureConfig {
            texture_id: "cold-press-watercolor".to_string(),
            strength: 0.65,
            scale: 1.0,
        }),
        true,
    );
    let (_, _, flat_paper) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();
    assert_ne!(
        flat_linen, flat_paper,
        "Changing canvas texture from linen-canvas to cold-press-watercolor must alter rendered pixels"
    );

    // 5. Removing canvas texture (None) restores pure flat white background
    doc.set_canvas_texture(None, true);
    let (_, _, flat_none) = renderer
        .render_document_flattened(&doc, None, &FlattenOptions::default())
        .unwrap();
    for y in 4..48u32 {
        for x in 4..48u32 {
            assert_eq!(
                pixel_at(&flat_none, w, x, y),
                [255, 255, 255, 255],
                "Removing canvas texture must restore pure white background"
            );
        }
    }
}

#[test]
fn test_canvas_texture_persistence_recovery_and_undo_redo() {
    let initial_tex = crate::CanvasTextureConfig {
        texture_id: "linen-canvas".to_string(),
        strength: 0.5,
        scale: 1.25,
    };
    let next_tex = crate::CanvasTextureConfig {
        texture_id: "cold-press-watercolor".to_string(),
        strength: 0.7,
        scale: 0.8,
    };

    let mut doc = Document::new_blank_with_texture(
        "doc-tex-io",
        "Paper Test",
        CanvasDimensions {
            width: 128,
            height: 128,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        Some(initial_tex.clone()),
        20,
    );

    // 1. Live-preview commit via set_canvas_texture_with_before + Undo/Redo
    doc.set_canvas_texture(Some(next_tex.clone()), false); // preview without history
    assert_eq!(doc.canvas_texture, Some(next_tex.clone()));
    let committed = doc.set_canvas_texture_with_before(
        Some(Some(initial_tex.clone())),
        Some(next_tex.clone()),
        true,
    );
    assert!(committed);
    assert_eq!(doc.layers.len(), 2);

    // Undo restores initial_tex
    let undo_res = doc.undo();
    assert!(undo_res.document_state_delta.is_some());
    assert_eq!(doc.canvas_texture, Some(initial_tex.clone()));

    // Redo restores next_tex
    let redo_res = doc.redo();
    assert!(redo_res.document_state_delta.is_some());
    assert_eq!(doc.canvas_texture, Some(next_tex.clone()));

    // 2. `.ink` ZIP round-trip preserves canvas_texture
    let serialized = crate::io::serialize_ink_document(&doc, 1, None).unwrap();
    let parsed =
        crate::io::parse_ink_document(&serialized.bytes, "doc-tex-reopened", "Paper Test.ink", 20)
            .unwrap();
    assert_eq!(parsed.canvas_texture, Some(next_tex.clone()));
    assert_eq!(parsed.layers.len(), 2);

    // 3. Crash recovery checkpoint + replay preserves canvas_texture
    let (manifest_json, inkg_bytes, _thumb) =
        crate::io::encode_document_checkpoint(&doc, None).unwrap();
    let (recovered, _, _) = crate::io::replay_recovery_into_document(
        "doc-tex-recovered",
        &manifest_json,
        Some(&inkg_bytes),
        &[],
        20,
    )
    .unwrap();
    assert_eq!(recovered.canvas_texture, Some(next_tex));
    assert_eq!(recovered.layers.len(), 2);
}

/// Regression Test: Zoomed-out Monochrome mode rendering across LOD 0..3.
///
/// Verifies that:
/// 1. Thin black ink lines on transparent monochrome layers render smoothly with anti-aliased
///    gray tones and zero broken/pixelated dropouts at zoomed-out scales (0.66, 0.50, 0.42, 0.25,
///    0.125, 0.06) including across tile seams.
/// 2. Coexisting black & white ink on the SAME monochrome layer (e.g., thin 1px black line on a
///    white-filled layer and 1px white highlight inside solid black) renders smoothly without
///    vanishing or snapping back to 1-bit pixelation, and `mono_express_white = false` cleanly
///    masks white while preserving smooth black ink alpha.
/// 3. Non-destructive Color layers in `ExpressionColor::Monochrome` preserve exact solid black/white
///    thresholding at zoomed-out LODs (0 and 2) AND invalidate LOD mipmaps when `mono_threshold`
///    changes.
/// 4. Live GPU strokes drawn on a zoomed-out monochrome layer render smoothly (no invisible lines
///    over white ink and no pen-down/pen-up snap).
/// 5. 100% zoom (`zoom = 1.0`, `dpr = 1.0`) and 1:1 `render_document_flattened` export remain
///    strictly crisp 1-bit binary monochrome.
#[test]
fn test_dx12_zoomed_out_monochrome_smooth_rendering_and_1bit_invariance() {
    use crate::brush::{CspBrushCombineMode, GpuBrushDab, NativeBrushConfig};

    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(512, 512) else {
        return;
    };

    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 512,
        height_px: 512,
        dpr: 1.0,
    };
    let display = CompositorDisplayConfig {
        show_checkerboard: false,
        ..CompositorDisplayConfig::default()
    };

    // ------------------------------------------------------------------------
    // Part A: Transparent monochrome ink layer (2px horizontal + 2px diagonal)
    // ------------------------------------------------------------------------
    {
        let mut doc = Document::new_blank(
            "doc-mono-zoom-out-lines",
            "Mono Lines",
            CanvasDimensions {
                width: 1024,
                height: 1024,
                dpi: 600,
            },
            CanvasColorMode::Monochrome,
            "#ffffff",
            60.0,
            20,
        );
        let ink_id = doc.layers[0].meta.id.clone();

        // 2px crisp horizontal black line crossing tile seams x=256 and x=512
        fill_layer_rect(&mut doc, &ink_id, RectI32::new(120, 511, 780, 2), [0, 0, 0, 255]);
        // 2px crisp diagonal black line (most sensitive to nearest-neighbor pixelation!)
        for step in 0..320 {
            let x = 200 + step;
            let y = 120 + step;
            fill_layer_rect(&mut doc, &ink_id, RectI32::new(x, y, 2, 2), [0, 0, 0, 255]);
        }

        let _ = renderer.sync_document(&mut doc, None);

        for &(zoom, pan_x, pan_y) in &[
            (0.66f32, 256.3f32, 256.2f32),  // LOD 0 + 2x2 SSAA
            (0.50f32, 256.25f32, 256.25f32), // LOD 1
            (0.42f32, 256.35f32, 256.15f32), // LOD 1 + 2x2 SSAA
            (0.25f32, 256.3f32, 256.2f32),  // LOD 2
            (0.125f32, 256.2f32, 256.3f32), // LOD 3
            (0.06f32, 256.2f32, 256.3f32),  // LOD 3 + 4x4 SSAA
        ] {
            let cam = CameraState {
                pan_x,
                pan_y,
                zoom,
                ..CameraState::default()
            };
            let _ = renderer.render_document_frame(
                &doc,
                None,
                &display,
                &vp,
                &cam,
                &[],
                false,
                false,
                &CursorConfig::default(),
                None,
                true,
            );
            let (_, _, rgba) = renderer.readback_headless_rgba8().unwrap();

            // 1. Horizontal line continuity (zero dropouts along the visible interior span)
            let sy_h = (pan_y + (512.0 - 512.0) * zoom).round() as i32;
            let sx_start = (pan_x + (160.0 - 512.0) * zoom).ceil() as i32;
            let sx_end = (pan_x + (860.0 - 512.0) * zoom).floor() as i32;
            for sx in sx_start.max(4)..=sx_end.min(507) {
                let mut col_min = 255u8;
                for dy in -2..=2 {
                    let py = (sy_h + dy).clamp(0, 511) as u32;
                    col_min = col_min.min(pixel_at(&rgba, 512, sx as u32, py)[0]);
                }
                assert!(
                    col_min < 245,
                    "Monochrome horizontal line dropped out at zoom={zoom}, sx={sx}: col_min={col_min}"
                );
            }

            // 2. Diagonal line must exhibit smooth anti-aliased intermediate gray shades (not 1-bit 0/255!)
            let mut aa_gray_count = 0usize;
            let mut diag_samples = 0usize;
            let d_x0 = (pan_x + (210.0 - 512.0) * zoom).floor().max(2.0) as u32;
            let d_x1 = (pan_x + (510.0 - 512.0) * zoom).ceil().min(509.0) as u32;
            let d_y0 = (pan_y + (130.0 - 512.0) * zoom).floor().max(2.0) as u32;
            let d_y1 = (pan_y + (430.0 - 512.0) * zoom).ceil().min(509.0) as u32;
            for py in d_y0..=d_y1 {
                for px in d_x0..=d_x1 {
                    let v = pixel_at(&rgba, 512, px, py)[0];
                    if v < 252 {
                        diag_samples += 1;
                    }
                    if (8..=247).contains(&v) {
                        aa_gray_count += 1;
                    }
                }
            }
            assert!(
                diag_samples > 0 && aa_gray_count > 0,
                "Zoomed-out monochrome diagonal at zoom={zoom} must be smoothly anti-aliased (got diag_samples={diag_samples}, aa_gray_count={aa_gray_count})"
            );
        }

        // Part E (check 1): 100% zoom (dpr=1.0) and 1:1 flattened export stay strictly crisp 1-bit!
        let cam_100 = CameraState {
            pan_x: 256.0,
            pan_y: 256.0,
            zoom: 1.0,
            ..CameraState::default()
        };
        let _ = renderer.render_document_frame(
            &doc,
            None,
            &display,
            &vp,
            &cam_100,
            &[],
            false,
            false,
            &CursorConfig::default(),
            None,
            true,
        );
        let (_, _, rgba_100) = renderer.readback_headless_rgba8().unwrap();
        for py in 10..500u32 {
            for px in 10..500u32 {
                let p = pixel_at(&rgba_100, 512, px, py);
                assert!(
                    (p[0] == 0 && p[1] == 0 && p[2] == 0)
                        || (p[0] == 255 && p[1] == 255 && p[2] == 255),
                    "100% monochrome viewport must stay strictly 1-bit binary, got {p:?} at ({px},{py})"
                );
            }
        }
        let (fw, fh, flat_1to1) = renderer
            .render_document_flattened(&doc, None, &FlattenOptions::default())
            .unwrap();
        assert_eq!((fw, fh), (1024, 1024));
        for y in (120..520u32).step_by(3) {
            for x in (120..900u32).step_by(3) {
                let p = pixel_at(&flat_1to1, fw, x, y);
                assert!(
                    (p[0] == 0 && p[1] == 0 && p[2] == 0)
                        || (p[0] == 255 && p[1] == 255 && p[2] == 255),
                    "1:1 monochrome flatten export must stay strictly 1-bit binary, got {p:?} at ({x},{y})"
                );
            }
        }

        renderer.tile_pool_mut().invalidate_document(&doc.id);
    }

    // ------------------------------------------------------------------------
    // Part B: Black + White ink coexisting on the SAME monochrome layer
    // ------------------------------------------------------------------------
    {
        let mut doc = Document::new_blank(
            "doc-mono-bw-same-layer",
            "Mono B+W",
            CanvasDimensions {
                width: 512,
                height: 512,
                dpi: 600,
            },
            CanvasColorMode::Monochrome,
            "#ffffff",
            60.0,
            20,
        );
        let ink_id = doc.layers[0].meta.id.clone();

        // Fill the entire ink layer with opaque white, then draw:
        // - 1px horizontal black line at y=128 (previously vanished completely at LOD 1/2!)
        // - solid black block at y=300..420 with a 1px white highlight line at y=360!
        fill_layer_rect(&mut doc, &ink_id, RectI32::new(0, 0, 512, 512), [255, 255, 255, 255]);
        fill_layer_rect(&mut doc, &ink_id, RectI32::new(32, 128, 448, 1), [0, 0, 0, 255]);
        fill_layer_rect(&mut doc, &ink_id, RectI32::new(32, 300, 448, 120), [0, 0, 0, 255]);
        fill_layer_rect(&mut doc, &ink_id, RectI32::new(48, 360, 416, 1), [255, 255, 255, 255]);

        let _ = renderer.sync_document(&mut doc, None);

        for &zoom in &[0.66f32, 0.50f32, 0.25f32] {
            let cam = CameraState {
                pan_x: 256.25,
                pan_y: 256.25,
                zoom,
                ..CameraState::default()
            };
            let _ = renderer.render_document_frame(
                &doc,
                None,
                &display,
                &vp,
                &cam,
                &[],
                false,
                false,
                &CursorConfig::default(),
                None,
                true,
            );
            let (_, _, rgba) = renderer.readback_headless_rgba8().unwrap();

            // 1px black line on white must survive as smooth anti-aliased gray (never pure white 255!)
            let sy_black = (cam.pan_y + (128.5 - 256.0) * zoom).round() as i32;
            let sx_l = (cam.pan_x + (64.0 - 256.0) * zoom).ceil() as i32;
            let sx_r = (cam.pan_x + (448.0 - 256.0) * zoom).floor() as i32;
            for sx in sx_l..=sx_r {
                let mut col_min = 255u8;
                for dy in -2..=2 {
                    col_min = col_min.min(pixel_at(&rgba, 512, sx as u32, (sy_black + dy) as u32)[0]);
                }
                assert!(
                    col_min < 235 && col_min > 5,
                    "1px black line on white-filled mono layer must render as smooth gray at zoom={zoom}, sx={sx}: got {col_min}"
                );
            }

            // 1px white highlight line inside solid black must survive as smooth gray (never pure black 0!)
            let sy_white = (cam.pan_y + (360.5 - 256.0) * zoom).round() as i32;
            for sx in sx_l..=sx_r {
                let mut col_max = 0u8;
                for dy in -2..=2 {
                    col_max = col_max.max(pixel_at(&rgba, 512, sx as u32, (sy_white + dy) as u32)[0]);
                }
                assert!(
                    col_max > 20 && col_max < 250,
                    "1px white highlight inside black mono ink must render as smooth gray at zoom={zoom}, sx={sx}: got {col_max}"
                );
            }
        }

        // Toggle `mono_express_white = false` over a colored background layer (explicit Color bg)
        doc.layers[1].meta.expression_color = Some(ExpressionColor::Color);
        doc.layers[1]
            .grid
            .fill_solid_layer(512, 512, [200, 220, 255, 255]);
        doc.layers[0].meta.mono_express_white = Some(false);
        let _ = renderer.sync_document(&mut doc, None);
        let cam_25 = CameraState {
            pan_x: 256.0,
            pan_y: 256.0,
            zoom: 0.25,
            ..CameraState::default()
        };
        let _ = renderer.render_document_frame(
            &doc,
            None,
            &display,
            &vp,
            &cam_25,
            &[],
            false,
            false,
            &CursorConfig::default(),
            None,
            true,
        );
        let (_, _, rgba_no_white) = renderer.readback_headless_rgba8().unwrap();
        // Pure-white region (y=64) must become transparent -> blue bg shows through!
        let bg_sample = pixel_at(
            &rgba_no_white,
            512,
            256,
            (cam_25.pan_y + (64.0 - 256.0) * 0.25).round() as u32,
        );
        assert!(
            bg_sample[2] > bg_sample[0] + 30,
            "mono_express_white=false must reveal underlying colored layer at zoom=0.25, got {bg_sample:?}"
        );
        // 1px black line (y=128) must STILL darken the blue bg smoothly (not discarded!)
        let sy_line = (cam_25.pan_y + (128.5 - 256.0) * 0.25).round() as i32;
        let mut line_min_b = 255u8;
        for dy in -1..=1 {
            line_min_b = line_min_b.min(pixel_at(&rgba_no_white, 512, 256, (sy_line + dy) as u32)[2]);
        }
        assert!(
            line_min_b < bg_sample[2].saturating_sub(20),
            "1px black line with mono_express_white=false must remain visible at zoom=0.25 (line_b={line_min_b}, bg_b={})",
            bg_sample[2]
        );

        renderer.tile_pool_mut().invalidate_document(&doc.id);
    }

    // ------------------------------------------------------------------------
    // Part C: Non-destructive Color layer with ExpressionColor::Monochrome & threshold
    // ------------------------------------------------------------------------
    {
        let mut doc = make_empty_doc("doc-mono-nondestructive-lod", 512, 512);
        let mut meta = LayerNodeMeta::new_raster("l1", "ColorAsMono");
        meta.expression_color = Some(ExpressionColor::Monochrome);
        meta.mono_threshold = Some(128);
        meta.mono_express_black = Some(true);
        meta.mono_express_white = Some(true);
        doc.layers.push(LayerNode {
            meta,
            grid: SparseLayerGrid::new(TileFormat::Color32Bit),
        });
        // Left half: red (lum ~ 0.299 < 0.5 -> black); right half: light gray (lum ~ 0.863 >= 0.5 -> white)
        fill_layer_rect(&mut doc, "l1", RectI32::new(0, 0, 256, 512), [255, 0, 0, 255]);
        fill_layer_rect(&mut doc, "l1", RectI32::new(256, 0, 256, 512), [220, 220, 220, 255]);
        let _ = renderer.sync_document(&mut doc, None);

        for &zoom in &[0.66f32, 0.25f32] {
            let cam = CameraState {
                pan_x: 256.3,
                pan_y: 256.0,
                zoom,
                ..CameraState::default()
            };
            let _ = renderer.render_document_frame(
                &doc,
                None,
                &display,
                &vp,
                &cam,
                &[],
                false,
                false,
                &CursorConfig::default(),
                None,
                true,
            );
            let (_, _, rgba) = renderer.readback_headless_rgba8().unwrap();
            let left_px = pixel_at(
                &rgba,
                512,
                (cam.pan_x - 100.0 * zoom).round() as u32,
                256,
            );
            let right_px = pixel_at(
                &rgba,
                512,
                (cam.pan_x + 100.0 * zoom).round() as u32,
                256,
            );
            assert_eq!(
                [left_px[0], left_px[1], left_px[2]],
                [0, 0, 0],
                "Non-destructive red (<128) must remain solid black at zoom={zoom}, got {left_px:?}"
            );
            assert_eq!(
                [right_px[0], right_px[1], right_px[2]],
                [255, 255, 255],
                "Non-destructive light gray (>=128) must remain solid white at zoom={zoom}, got {right_px:?}"
            );
        }

        // Lower mono_threshold to 64 (0.251 < 0.299) -> left red half must flip to white even at LOD 2!
        doc.layer_mut("l1").unwrap().meta.mono_threshold = Some(64);
        let cam_25 = CameraState {
            pan_x: 256.0,
            pan_y: 256.0,
            zoom: 0.25,
            ..CameraState::default()
        };
        let _ = renderer.render_document_frame(
            &doc,
            None,
            &display,
            &vp,
            &cam_25,
            &[],
            false,
            false,
            &CursorConfig::default(),
            None,
            true,
        );
        let (_, _, rgba_t64) = renderer.readback_headless_rgba8().unwrap();
        let left_after = pixel_at(&rgba_t64, 512, 230, 256);
        assert_eq!(
            [left_after[0], left_after[1], left_after[2]],
            [255, 255, 255],
            "Lowering mono_threshold below red's luma must invalidate LOD mipmap and render white at zoom=0.25, got {left_after:?}"
        );

        renderer.tile_pool_mut().invalidate_document(&doc.id);
    }

    // ------------------------------------------------------------------------
    // Part D: Live GPU stroke smoothness over white-filled monochrome layer at zoom=0.5
    // ------------------------------------------------------------------------
    {
        let mut doc = Document::new_blank(
            "doc-mono-live-stroke-zoom-out",
            "Mono Live",
            CanvasDimensions {
                width: 512,
                height: 512,
                dpi: 600,
            },
            CanvasColorMode::Monochrome,
            "#ffffff",
            60.0,
            20,
        );
        let ink_id = doc.layers[0].meta.id.clone();
        fill_layer_rect(&mut doc, &ink_id, RectI32::new(0, 0, 512, 512), [255, 255, 255, 255]);
        let _ = renderer.sync_document(&mut doc, None);

        let brush = NativeBrushConfig {
            size: 3.0,
            opacity: 1.0,
            anti_alias: 0,
            fg_color: [0.0, 0.0, 0.0],
            brush_combine_mode: CspBrushCombineMode::Normal,
            ..Default::default()
        };
        renderer.begin_gpu_stroke(512, 512, true, brush, [0.0, 0.0]);
        let dabs: Vec<GpuBrushDab> = (0..80)
            .map(|i| {
                let p = 180.0 + i as f32 * 1.5;
                GpuBrushDab {
                    pos_size: [p, p, 1.5, 1.5],
                    rot_tip: [1.0, 0.0, 0.0, 1.0],
                    color_rgba: [0.0, 0.0, 0.0, 1.0],
                    bg_grain: [0.0; 4],
                    extra: [1.0, 1.0, 1.0, 0.0],
                }
            })
            .collect();
        let _ = renderer.stamp_gpu_stroke_dabs(&dabs, &[]);

        let cam_50 = CameraState {
            pan_x: 256.25,
            pan_y: 256.25,
            zoom: 0.5,
            ..CameraState::default()
        };
        let _ = renderer.render_document_frame_with_brush(
            &doc,
            None,
            &display,
            &vp,
            &cam_50,
            &[],
            false,
            true,
            &[],
            Some(DocBounds {
                min_x: 160,
                min_y: 160,
                max_x: 320,
                max_y: 320,
            }),
            &CursorConfig::default(),
            None,
            true,
        );
        let (_, _, live_rgba) = renderer.readback_headless_rgba8().unwrap();
        let mut dark_px = 0usize;
        let mut smooth_gray_px = 0usize;
        for py in 210..295u32 {
            for px in 210..295u32 {
                let v = pixel_at(&live_rgba, 512, px, py)[0];
                if v < 245 {
                    dark_px += 1;
                }
                if (10..=245).contains(&v) {
                    smooth_gray_px += 1;
                }
            }
        }
        assert!(
            dark_px > 20 && smooth_gray_px > 10,
            "Live monochrome black stroke over white at zoom=0.5 must be visible and smoothly anti-aliased (dark_px={dark_px}, smooth_gray_px={smooth_gray_px})"
        );

        renderer.clear_live_stroke();
        renderer.tile_pool_mut().invalidate_document(&doc.id);
    }
}

/// Heavy zoom-out of a 20 000 px canvas draws from LOD 4 / LOD 5 tiles (4096 / 8192 doc px per
/// tile) and still shows the right colours where solid and textured tiles meet.
#[test]
fn test_20k_canvas_heavy_zoom_out_renders_from_lod4_and_lod5() {
    use crate::tiles::{TileKind, BYTES_32BIT, MAX_TILE_LOD};
    use crate::{TileCoord, TileData, TILE_SIZE};
    use std::sync::Arc;

    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(640, 640) else {
        return;
    };
    assert_eq!(MAX_TILE_LOD, 5);

    // Tiles x 0..5120 are solid red, x 5120..10240 textured blue (never compacts to solid),
    // all in rows y 0..2048 of a 20 000 × 20 000 canvas.
    let mut doc = make_empty_doc("doc-20k-lod45", 20_000, 20_000);
    let lid = "layer-20k".to_string();
    let mut meta = LayerNodeMeta::new_raster(&lid, "20K");
    meta.visible = true;
    let mut grid = SparseLayerGrid::new(TileFormat::Color32Bit);
    let red = [220u8, 30, 30, 255];
    let blue = [30u8, 60, 220, 255];
    for ty in 0..8i32 {
        for tx in 0..40i32 {
            let tile = if tx < 20 {
                TileData::new_solid(TileFormat::Color32Bit, TileKind::Raster, red)
            } else {
                let mut rgba = vec![0u8; BYTES_32BIT];
                for (i, px) in rgba.chunks_exact_mut(4).enumerate() {
                    px.copy_from_slice(&blue);
                    if i % TILE_SIZE == 0 {
                        px[1] = 64; // one faintly different column keeps the tile non-solid
                    }
                }
                TileData::from_raw(TileFormat::Color32Bit, TileKind::Raster, rgba)
            };
            grid.set_tile(TileCoord::new(tx, ty), Arc::new(tile));
        }
    }
    doc.layers.push(LayerNode { meta, grid });
    renderer.sync_document_lazy(&doc);

    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 640,
        height_px: 640,
        dpr: 1.0,
    };
    for (zoom, lod) in [(0.03f32, 5u8), (0.05, 4)] {
        assert_eq!(select_lod_for_zoom(zoom), lod);
        // `pan` is where the doc centre lands: put doc (0, 0) at screen (20, 20).
        let origin = 20.0f32;
        let cam = CameraState {
            pan_x: origin + 10_000.0 * zoom,
            pan_y: origin + 10_000.0 * zoom,
            zoom,
            ..CameraState::default()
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
        let (w, _, rgba) = renderer.readback_headless_rgba8().unwrap();
        let at = |doc_x: f32, doc_y: f32| {
            pixel_at(
                &rgba,
                w,
                (origin + doc_x * zoom) as u32,
                (origin + doc_y * zoom) as u32,
            )
        };
        let close = |a: [u8; 4], b: [u8; 4]| a.iter().zip(b).all(|(x, y)| x.abs_diff(y) <= 8);
        let red_px = at(2560.0, 1024.0);
        let blue_px = at(7680.0, 1024.0);
        assert!(close(red_px, red), "zoom {zoom}: red region drew {red_px:?}");
        assert!(close(blue_px, blue), "zoom {zoom}: blue region drew {blue_px:?}");

        // The mixed tile at the canvas origin is a real (non-solid) mip tile at this LOD.
        let key = renderer
            .tile_pool_mut()
            .try_make_key(&doc.id, &lid, lod, TileCoord::new(0, 0))
            .expect("layer key interned");
        assert!(
            renderer.tile_pool_mut().get_slot(&key).is_some(),
            "zoom {zoom}: LOD {lod} tile (0,0) was not built"
        );
    }
}

/// With 8-bit viewport targets (integrated GPUs, software adapters, 4K) the composite is already
/// quantized before present: pure black/white stay speckle-free and a fractional 128.5 blend
/// lands on ONE neighbouring level (no stray values), and VRAM per surface halves.
#[test]
fn test_8bit_compositor_targets_quantize_cleanly_and_halve_surface_vram() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(128, 128) else {
        return;
    };
    renderer.force_compositor_target_format(wgpu::TextureFormat::Rgba16Float);
    let vram_16f = renderer.compositor_mut().targets_allocated_vram_bytes();
    renderer.force_compositor_target_format(wgpu::TextureFormat::Rgba8Unorm);
    assert_eq!(renderer.compositor_target_format(), wgpu::TextureFormat::Rgba8Unorm);
    let vram_8 = renderer.compositor_mut().targets_allocated_vram_bytes();
    assert!(vram_8 * 2 <= vram_16f, "8-bit targets must halve surface VRAM ({vram_8} vs {vram_16f})");

    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 128,
        height_px: 128,
        dpr: 1.0,
    };
    let cam = CameraState {
        pan_x: 64.0,
        pan_y: 64.0,
        zoom: 1.0,
        ..CameraState::default()
    };
    let mut doc = make_empty_doc("doc-8bit-targets", 128, 128);
    let mut top = LayerNodeMeta::new_raster("top-half", "Top 50%");
    top.opacity = 0.5;
    top.blend_mode = crate::document::types::BlendMode::Multiply;
    let base = LayerNodeMeta::new_raster("base", "Base");
    doc.layers.push(LayerNode {
        meta: top,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    doc.layers.push(LayerNode {
        meta: base,
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    fill_layer_rect(&mut doc, "base", RectI32::new(0, 0, 128, 24), [0, 0, 0, 255]);
    fill_layer_rect(&mut doc, "base", RectI32::new(0, 24, 128, 72), [200, 200, 200, 255]);
    fill_layer_rect(&mut doc, "top-half", RectI32::new(0, 24, 128, 72), [100, 100, 100, 255]);
    fill_layer_rect(&mut doc, "base", RectI32::new(0, 96, 128, 32), [255, 255, 255, 255]);
    let _ = renderer.sync_document(&mut doc, None);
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
    let (_, _, rgba) = renderer.readback_headless_rgba8().unwrap();
    for y in 4..20 {
        for x in 16..112 {
            assert_eq!(pixel_at(&rgba, 128, x, y), [0, 0, 0, 255], "black speckle at ({x},{y})");
        }
    }
    for y in 100..124 {
        for x in 16..112 {
            assert_eq!(pixel_at(&rgba, 128, x, y), [255, 255, 255, 255], "white speckle at ({x},{y})");
        }
    }
    // Multiply 50%: 200 * (0.5 + 0.5 * 100/255) = 139.2 -> one clean level within ±1.
    let first = pixel_at(&rgba, 128, 40, 40)[0];
    assert!((138..=140).contains(&first), "multiply 50% composite off: {first}");
    for y in 40..56 {
        for x in 40..56 {
            assert_eq!(pixel_at(&rgba, 128, x, y)[0], first, "8-bit composite must be flat at ({x},{y})");
        }
    }
    renderer.tile_pool_mut().invalidate_document(&doc.id);
}

/// Continuous Scroll regression: neighbor ghost pages must stay visible on EVERY frame —
/// single-pass (camera moving / caching off), the stack-cache composite path (idle/settled
/// frames where Step 4 rebuilds FinalScene), the Fast-Path-A idle present, and live-stroke
/// frames — whenever `neighbor_slots` is non-empty. Write-mode ghost quads make the redraw
/// pixel-idempotent across idle frames (no double-composite drift). Empty slots keep the
/// zero-overhead contract: no ghost pixels, matte everywhere outside the doc rect.
#[test]
fn test_neighbor_ghosts_visible_on_single_pass_stack_cache_and_fast_paths() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut renderer) = try_headless_renderer(256, 256) else {
        return;
    };

    // 128x128 doc with one white raster layer; viewport 256x256 so a neighbor page
    // above the doc is partially visible.
    let mut doc = make_empty_doc("doc-ghost-paths", 128, 128);
    doc.layers.push(LayerNode {
        meta: LayerNodeMeta::new_raster("base", "Base"),
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    doc.active_layer_id = Some("base".into());
    fill_layer_rect(&mut doc, "base", RectI32::new(0, 0, 128, 128), [255, 255, 255, 255]);

    // Neighbor page ABOVE the active page (active-doc px; 28px gap like the TS layout):
    // doc [0,0,128,128] -> neighbor [0,-156,128,128]. Magenta paper backdrop, no texture.
    doc.set_neighbor_page_slots(vec![NeighborPageSlot {
        page_id: "nb-up".into(),
        world_rect: [0.0, -156.0, 128.0, 128.0],
        backdrop_rgba: [1.0, 0.0, 1.0, 1.0],
        opacity: 1.0,
    }])
    .unwrap();

    // Camera: pan = (128,128) centers the doc in the viewport at zoom 1 -> doc occupies
    // screen [64..192]^2; the neighbor's screen band is y in [-92..36), so (96,16) lands
    // inside the visible ghost strip, >1px from the doc border (no chrome interference).
    let vp = ViewportRect { x_px: 0, y_px: 0, width_px: 256, height_px: 256, dpr: 1.0 };
    let cam = CameraState { pan_x: 128.0, pan_y: 128.0, zoom: 1.0, ..Default::default() };

    let is_ghost = |px: [u8; 4]| px[0] > 180 && px[1] < 80 && px[2] > 180;

    // Frame 1: single-pass path (stack caching disabled) -> ghosts visible.
    let display_single = CompositorDisplayConfig {
        show_checkerboard: false,
        layer_stack_caching: false,
        ..Default::default()
    };
    renderer.render_document_frame(&doc, None, &display_single, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
    let (w, _, rgba1) = renderer.readback_headless_rgba8().unwrap();
    let ghost1 = pixel_at(&rgba1, w, 96, 16);
    assert!(is_ghost(ghost1), "single-pass frame must show neighbor ghosts, got {ghost1:?}");

    // Frame 2: stack-cache path (caching on, camera stationary, ghosts unchanged).
    // The first idle frame misses Fast Path A (last_final_scene_sig is None after the
    // single-pass frame), so Step 4 rebuilds FinalScene and would wipe the ghost pixels —
    // the pre-present ghost redraw must restore them.
    let mut display_stack = CompositorDisplayConfig {
        show_checkerboard: false,
        layer_stack_caching: true,
        ..Default::default()
    };
    renderer.render_document_frame(&doc, None, &display_stack, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
    let (_, _, rgba2) = renderer.readback_headless_rgba8().unwrap();
    let ghost2 = pixel_at(&rgba2, w, 96, 16);
    assert!(is_ghost(ghost2), "stack-cache frame must show neighbor ghosts, got {ghost2:?}");

    // Frame 3: Fast Path A (everything unchanged) -> ghosts still visible AND
    // pixel-identical to frame 2 (write-mode redraw is idempotent).
    renderer.render_document_frame(&doc, None, &display_stack, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
    let (_, _, rgba3) = renderer.readback_headless_rgba8().unwrap();
    let ghost3 = pixel_at(&rgba3, w, 96, 16);
    assert!(is_ghost(ghost3), "Fast-Path-A frame must show neighbor ghosts, got {ghost3:?}");
    assert_eq!(ghost3, ghost2, "idle ghost redraw must be pixel-identical (write mode)");

    // Frame 4: live stroke on the stack path (dirty-rect scissor) -> ghosts still visible.
    let dabs = [DabInstance {
        center_doc: [64.0, 64.0],
        radius_doc: 16.0,
        hardness: 1.0,
        color_rgba: [1.0, 0.0, 0.0, 1.0],
    }];
    renderer.render_document_frame(&doc, None, &display_stack, &vp, &cam, &dabs, false, true, &CursorConfig::default(), None, true);
    let (_, _, rgba4) = renderer.readback_headless_rgba8().unwrap();
    let ghost4 = pixel_at(&rgba4, w, 96, 16);
    assert!(is_ghost(ghost4), "live-stroke frame must show neighbor ghosts, got {ghost4:?}");
    renderer.clear_live_stroke();

    // Control: the doc region stays white — ghost quads never leak inside the doc rect.
    // (160,160) screen = doc (96,96), outside the red dab's [48..80]^2 doc footprint.
    let doc_px = pixel_at(&rgba4, w, 160, 160);
    assert!(
        doc_px[0] > 200 && doc_px[1] > 200 && doc_px[2] > 200,
        "doc region must stay white, got {doc_px:?}"
    );

    // Empty slots: zero-overhead contract — no ghost pixels outside the doc rect.
    let mut doc_empty = make_empty_doc("doc-ghost-empty", 128, 128);
    doc_empty.layers.push(LayerNode {
        meta: LayerNodeMeta::new_raster("base", "Base"),
        grid: SparseLayerGrid::new(TileFormat::Color32Bit),
    });
    doc_empty.active_layer_id = Some("base".into());
    fill_layer_rect(&mut doc_empty, "base", RectI32::new(0, 0, 128, 128), [255, 255, 255, 255]);
    renderer.render_document_frame(&doc_empty, None, &display_single, &vp, &cam, &[], false, false, &CursorConfig::default(), None, true);
    let (_, _, rgba5) = renderer.readback_headless_rgba8().unwrap();
    let empty_px = pixel_at(&rgba5, w, 96, 16);
    assert!(
        !is_ghost(empty_px),
        "empty neighbor_slots must not paint ghosts, got {empty_px:?}"
    );
}

/// Phase 2A `cross` arms repeat pages: multiple slots MAY share one `page_id`
/// (the texture map dedups pixel data per page_id, so shared references cost
/// one GPU texture). The slot list must accept duplicate references; only an
/// empty `page_id` stays rejected.
#[test]
fn test_neighbor_slots_accept_duplicate_page_ids() {
    let mut doc = make_empty_doc("doc-dup-slots", 64, 64);
    let mk = |world_rect: [f32; 4]| NeighborPageSlot {
        page_id: "page-a".into(),
        world_rect,
        backdrop_rgba: [1.0, 1.0, 1.0, 1.0],
        opacity: 1.0,
    };
    doc.set_neighbor_page_slots(vec![
        mk([0.0, -92.0, 64.0, 64.0]),
        mk([-92.0, 0.0, 64.0, 64.0]),
    ])
    .expect("duplicate page_ids must be accepted (shared ghost texture)");
    assert_eq!(doc.neighbor_slots.len(), 2);

    // Empty page_id is still rejected.
    assert!(doc
        .set_neighbor_page_slots(vec![NeighborPageSlot {
            page_id: String::new(),
            world_rect: [0.0, 0.0, 64.0, 64.0],
            backdrop_rgba: [1.0, 1.0, 1.0, 1.0],
            opacity: 1.0,
        }])
        .is_err());
}
