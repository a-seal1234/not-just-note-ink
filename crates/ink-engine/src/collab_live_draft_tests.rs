//! Phase 2 collaboration: live remote strokes ("drafts").
//!
//! * dab generation: spacing, NaN / lost-chunk safety, symmetry;
//! * GPU `RemotePeerDraftManager`: paged atlas beyond 128 tiles, VRAM released on dispose;
//! * GPU compositing at the layer's own position: Z-order, real eraser (destination-out),
//!   alpha lock (source-atop), hidden layer — in both the stack-cached and the direct path;
//! * CPU `CpuRemoteDraftManager` + CPU viewport compositing (same cases);
//! * author side: `CollabLiveStrokeStart/Chunk/Cancel` events with collab points on / off.

use crate::brush::NativeBrushConfig;
use crate::clock;
use crate::collab::{
    composite_straight_px, CpuRemoteDraftManager, DraftBrush, DraftComposite, DraftPath,
    RemoteStrokePoint, RemoteStrokeStartParams, DRAFT_PAGE_LAYERS,
};
use crate::compositor::CompositorDisplayConfig;
use crate::cpu::viewport::{CpuViewParams, CpuViewportRenderer, SampleQuality};
use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta};
use crate::engine::{EngineConfig, EngineHandle};
use crate::gpu::GpuRenderer;
use crate::ring::InputProducers;
use crate::stroke::{SymmetryMode, SymmetryRulerConfig};
use crate::tiles::{RectI32, TILE_SIZE};
use crate::types::{
    CameraState, CursorConfig, EngineCommand, EngineEvent, GpuInitPreferences, NativeInputSample,
    SurfaceTarget, ViewportRect,
};
use std::time::{Duration, Instant};

const W: u32 = 256;
const H: u32 = 256;

fn make_doc(id: &str, w: u32, h: u32) -> Document {
    Document::new_blank(
        id,
        id,
        CanvasDimensions {
            width: w,
            height: h,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "transparent",
        60.0,
        50,
    )
}

fn fill(doc: &mut Document, layer_id: &str, x: i32, y: i32, w: u32, h: u32, rgba: [u8; 4]) {
    let mut px = vec![0u8; (w * h * 4) as usize];
    for p in px.chunks_exact_mut(4) {
        p.copy_from_slice(&rgba);
    }
    let layer = doc.layer_mut(layer_id).expect("layer");
    layer
        .grid
        .write_rgba8_rect(&px, RectI32::new(x, y, w, h), 128, None)
        .expect("write rect");
}

/// Doc with the default (active, lower) layer `low` and a new layer `top` above it.
fn two_layer_doc(id: &str) -> (Document, String, String) {
    let mut doc = make_doc(id, W, H);
    let low = doc.active_layer_id.clone().expect("active layer");
    let low_idx = doc.layer_index(&low).expect("low index");
    doc.add_layer(
        LayerNodeMeta::new_raster("top".to_string(), "Top".to_string()),
        Some(low_idx),
        false,
        false,
    );
    doc.active_layer_id = Some(low.clone());
    (doc, low, "top".to_string())
}

fn line(x0: f32, x1: f32, y: f32, n: usize) -> Vec<RemoteStrokePoint> {
    (0..n)
        .map(|i| RemoteStrokePoint::new(x0 + (x1 - x0) * i as f32 / (n - 1) as f32, y, 1.0))
        .collect()
}

fn brush(peer: &str, stroke: &str, layer: &str, color: &str, size: f32) -> RemoteStrokeStartParams {
    RemoteStrokeStartParams::basic(peer, stroke, layer, color, size)
}

// ----------------------------------------------------------------------------
// Dab generation
// ----------------------------------------------------------------------------

#[test]
fn draft_path_spacing_is_even_and_survives_nan_and_lost_chunks() {
    let mut p = brush("a", "s", "l", "#000000", 20.0);
    p.spacing = 0.1; // 2 px between dabs
    let b = DraftBrush::from_params(&p);
    let mut path = DraftPath::default();
    let mut dabs = Vec::new();
    path.extend(&b, &line(0.0, 100.0, 10.0, 11), &mut dabs);
    assert_eq!(dabs.len(), 51, "first dab + one every 2 px over 100 px");
    for w in dabs.windows(2) {
        let d = (w[1].x - w[0].x).hypot(w[1].y - w[0].y);
        assert!((d - 2.0).abs() < 1e-3, "even spacing, got {d}");
    }

    // Garbage points are dropped, never turning into NaN dabs.
    let before = dabs.len();
    path.extend(
        &b,
        &[
            RemoteStrokePoint::new(f32::NAN, 10.0, 1.0),
            RemoteStrokePoint::new(101.0, f32::INFINITY, 1.0),
            RemoteStrokePoint::new(102.0, 10.0, f32::NAN),
        ],
        &mut dabs,
    );
    assert!(dabs[before..].iter().all(|d| d.x.is_finite() && d.y.is_finite() && d.alpha.is_finite()));
    assert_eq!(dabs.len(), before + 1, "carry keeps the 2 px rhythm across chunks");

    // A lost chunk (big jump) bridges with evenly spaced dabs, no burst and no gap jump.
    let before = dabs.len();
    path.extend(&b, &[RemoteStrokePoint::new(302.0, 10.0, 1.0)], &mut dabs);
    assert_eq!(dabs.len() - before, 100);
    let last = path.last_point().unwrap();
    assert_eq!((last.x, last.y), (302.0, 10.0));
}

#[test]
fn draft_pressure_width_and_flow_follow_the_brush() {
    let mut p = brush("a", "s", "l", "#000000", 40.0);
    p.use_pressure_size = true;
    p.min_size_factor = 0.5;
    p.use_pressure_opacity = true;
    p.flow = 0.5;
    let b = DraftBrush::from_params(&p);
    let mut path = DraftPath::default();
    let mut dabs = Vec::new();
    path.extend(&b, &[RemoteStrokePoint::new(0.0, 0.0, 0.0)], &mut dabs);
    assert!((dabs[0].radius - 10.0).abs() < 1e-4, "min size factor at zero pressure");
    assert_eq!(dabs[0].alpha, 0.0);
    let mut pt = RemoteStrokePoint::new(50.0, 0.0, 1.0);
    pt.width = 12.0; // the author's own width wins
    let mut path = DraftPath::default();
    dabs.clear();
    path.extend(&b, &[pt], &mut dabs);
    assert!((dabs[0].radius - 6.0).abs() < 1e-4);
    assert!((dabs[0].alpha - 0.5).abs() < 1e-4);
}

#[test]
fn draft_symmetry_expands_every_branch() {
    let mut p = brush("a", "s", "l", "#000000", 10.0);
    p.symmetry = Some(SymmetryRulerConfig {
        enabled: true,
        visible: true,
        mode: SymmetryMode::Radial,
        center_x: 100.0,
        center_y: 100.0,
        angle_deg: 0.0,
        radial_count: 4,
    });
    let b = DraftBrush::from_params(&p);
    assert_eq!(b.branches.len(), 3, "4-way radial = identity + 3 copies");
    let mut path = DraftPath::default();
    let mut dabs = Vec::new();
    path.extend(&b, &[RemoteStrokePoint::new(150.0, 100.0, 1.0)], &mut dabs);
    assert_eq!(dabs.len(), 4);
    let mut pts: Vec<(i32, i32)> = dabs.iter().map(|d| (d.x.round() as i32, d.y.round() as i32)).collect();
    pts.sort();
    assert_eq!(pts, vec![(50, 100), (100, 50), (100, 150), (150, 100)]);
}

#[test]
fn draft_composite_modes_on_one_pixel() {
    // Eraser lowers alpha and never paints white.
    let mut px = [255u8, 0, 0, 255];
    composite_straight_px(&mut px, [1.0, 1.0, 1.0], 0.5, DraftComposite::DestOut);
    assert_eq!(px[0], 255, "erased pixel keeps its red, it is not whitened");
    assert!((px[3] as i32 - 128).abs() <= 1);
    // Alpha-locked: color changes, alpha does not; transparent pixels stay transparent.
    let mut px = [255u8, 0, 0, 128];
    composite_straight_px(&mut px, [0.0, 0.0, 1.0], 1.0, DraftComposite::Atop);
    assert_eq!(px, [0, 0, 255, 128]);
    let mut px = [0u8, 0, 0, 0];
    composite_straight_px(&mut px, [0.0, 0.0, 1.0], 1.0, DraftComposite::Atop);
    assert_eq!(px[3], 0);
    // Over on transparent.
    let mut px = [0u8, 0, 0, 0];
    composite_straight_px(&mut px, [0.0, 1.0, 0.0], 0.25, DraftComposite::Over);
    assert_eq!(px, [0, 255, 0, 64]);
}

// ----------------------------------------------------------------------------
// CPU manager + CPU viewport compositing
// ----------------------------------------------------------------------------

#[test]
fn cpu_draft_manager_lifecycle() {
    let mut m = CpuRemoteDraftManager::new();
    m.start_stroke(brush("p1", "s1", "L", "#ff0000", 16.0));
    assert!(!m.has_active_drafts(), "no pixels before the first chunk");
    m.push_chunk("p1", "s1", &line(10.0, 600.0, 20.0, 12));
    assert!(m.has_active_drafts());
    assert!(m.layer_has_drafts("L"));
    assert!(m.allocated_bytes() >= 3 * TILE_SIZE * TILE_SIZE, "spans 3 tiles");
    assert_ne!(m.region_version(0, 0, 0), 0);
    assert_eq!(m.region_version(0, 5, 5), 0);
    let rev = m.revision();
    m.push_chunk("unknown", "s1", &line(0.0, 10.0, 0.0, 2));
    assert_eq!(m.revision(), rev, "chunks of unknown strokes are ignored");

    m.start_stroke(brush("p2", "s2", "L", "#00ff00", 8.0));
    m.push_chunk("p2", "s2", &line(10.0, 20.0, 40.0, 2));
    m.dispose_stroke("p1", "s1");
    assert_eq!(m.active_session_count(), 1);
    m.dispose_peer("p2");
    assert_eq!(m.active_session_count(), 0);
    assert_eq!(m.allocated_bytes(), 0);

    // Safety timeouts.
    m.start_stroke(brush("p3", "s3", "L", "#00ff00", 8.0));
    m.push_chunk("p3", "s3", &line(10.0, 20.0, 40.0, 2));
    m.finish_stroke("p3", "s3");
    assert!(!m.expire_stale(Instant::now()));
    assert!(m.expire_stale(Instant::now() + Duration::from_secs(11)));
    m.start_stroke(brush("p4", "s4", "L", "#00ff00", 8.0));
    assert!(m.expire_stale(Instant::now() + Duration::from_secs(31)), "idle author");
    assert_eq!(m.active_session_count(), 0);

    m.start_stroke(brush("p5", "s5", "L", "#00ff00", 8.0));
    m.start_stroke(brush("p5", "s6", "Other", "#00ff00", 8.0));
    m.dispose_layer("L");
    assert_eq!(m.active_session_count(), 1);
    m.clear_all();
    assert_eq!(m.active_session_count(), 0);
}

fn cpu_params() -> CpuViewParams {
    CpuViewParams {
        camera: CameraState {
            pan_x: W as f32 * 0.5,
            pan_y: H as f32 * 0.5,
            zoom: 1.0,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        },
        width_px: W,
        height_px: H,
        dpr: 1.0,
        show_checkerboard: false,
        matte_rgb: [10, 20, 30],
        quality: SampleQuality::Smooth,
    }
}

fn cpu_px(r: &CpuViewportRenderer, x: u32, y: u32) -> [u8; 3] {
    let p = r.canvas[(y * W + x) as usize];
    [((p >> 16) & 255) as u8, ((p >> 8) & 255) as u8, (p & 255) as u8]
}

#[test]
fn cpu_compositing_respects_z_order_eraser_alpha_lock_and_visibility() {
    let (mut doc, low, top) = two_layer_doc("cpu-drafts");
    fill(&mut doc, &low, 0, 0, W, H, [0, 200, 0, 255]); // green below
    fill(&mut doc, &top, 64, 64, 128, 128, [0, 0, 255, 255]); // blue square above
    let params = cpu_params();
    let mut r = CpuViewportRenderer::new();
    let mut m = CpuRemoteDraftManager::new();
    r.render_with_drafts(Some(&doc), None, &params, None);
    assert_eq!(cpu_px(&r, 128, 128), [0, 0, 255]);

    // 1. Red draft on the LOWER layer: hidden under the blue square, visible beside it.
    m.start_stroke(brush("p", "s1", &low, "#ff0000", 30.0));
    m.push_chunk("p", "s1", &line(10.0, 246.0, 128.0, 20));
    r.render_with_drafts(Some(&doc), None, &params, Some(&m));
    assert_eq!(cpu_px(&r, 128, 128), [0, 0, 255], "upper layer covers the draft");
    let side = cpu_px(&r, 30, 128);
    assert!(side[0] > 230 && side[1] < 30, "draft visible where nothing covers it: {side:?}");
    m.dispose_stroke("p", "s1");
    r.render_with_drafts(Some(&doc), None, &params, None);
    assert_eq!(cpu_px(&r, 30, 128), [0, 200, 0], "dispose removes the draft");

    // 2. Eraser draft on the TOP layer: the blue square is erased down to the green layer
    //    (not white), and the lower layer is untouched.
    let mut e = brush("p", "s2", &top, "#ffffff", 30.0);
    e.is_eraser = true;
    m.start_stroke(e);
    m.push_chunk("p", "s2", &line(10.0, 246.0, 128.0, 20));
    r.render_with_drafts(Some(&doc), None, &params, Some(&m));
    assert_eq!(cpu_px(&r, 128, 128), [0, 200, 0], "erased to the layer below");
    assert_eq!(cpu_px(&r, 128, 80), [0, 0, 255], "outside the eraser path untouched");
    m.dispose_stroke("p", "s2");

    // 3. Alpha-locked top layer: a red draft recolors the square only.
    doc.layer_mut(&top).unwrap().meta.alpha_locked = Some(true);
    m.start_stroke(brush("p", "s3", &top, "#ff0000", 30.0));
    m.push_chunk("p", "s3", &line(10.0, 246.0, 128.0, 20));
    r.render_with_drafts(Some(&doc), None, &params, Some(&m));
    assert_eq!(cpu_px(&r, 128, 128), [255, 0, 0]);
    assert_eq!(cpu_px(&r, 30, 128), [0, 200, 0], "no paint outside the locked alpha");
    m.dispose_stroke("p", "s3");
    doc.layer_mut(&top).unwrap().meta.alpha_locked = Some(false);

    // 4. Hidden layer: its draft is not drawn.
    doc.layer_mut(&top).unwrap().meta.visible = false;
    m.start_stroke(brush("p", "s4", &top, "#ff0000", 30.0));
    m.push_chunk("p", "s4", &line(10.0, 246.0, 128.0, 20));
    r.render_with_drafts(Some(&doc), None, &params, Some(&m));
    assert_eq!(cpu_px(&r, 30, 128), [0, 200, 0]);
}

// ----------------------------------------------------------------------------
// GPU manager + GPU compositing
// ----------------------------------------------------------------------------

fn headless(w: u32, h: u32, doc_w: u32, doc_h: u32) -> Option<GpuRenderer> {
    match GpuRenderer::new(SurfaceTarget::Headless { width: w, height: h }, doc_w, doc_h) {
        Ok(r) => Some(r),
        Err(err) => {
            eprintln!("Skipping GPU draft test (no adapter): {err}");
            None
        }
    }
}

fn gpu_render(r: &mut GpuRenderer, doc: &Document, caching: bool) -> Vec<u8> {
    let disp = CompositorDisplayConfig {
        show_checkerboard: false,
        matte_color: [0.0, 0.0, 0.0, 1.0],
        layer_stack_caching: caching,
        ..Default::default()
    };
    let vp = ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: W,
        height_px: H,
        dpr: 1.0,
    };
    let cam = CameraState {
        pan_x: W as f32 * 0.5,
        pan_y: H as f32 * 0.5,
        zoom: 1.0,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    };
    let cursor = CursorConfig::default();
    // Two frames: the first one (re)builds the stack caches.
    for _ in 0..2 {
        r.render_document_frame(doc, None, &disp, &vp, &cam, &[], false, false, &cursor, None, true);
    }
    r.readback_headless_rgba8().expect("readback").2
}

fn gpx(px: &[u8], x: u32, y: u32) -> [u8; 3] {
    let i = ((y * W + x) * 4) as usize;
    [px[i], px[i + 1], px[i + 2]]
}

fn near(a: [u8; 3], b: [u8; 3]) -> bool {
    a.iter().zip(b.iter()).all(|(x, y)| x.abs_diff(*y) <= 12)
}

#[test]
fn gpu_draft_pool_grows_past_128_tiles_and_releases_vram() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut r) = headless(64, 64, 4096, 4096) else {
        return;
    };
    assert_eq!(r.remote_drafts().allocated_vram_bytes(), 0, "0 VRAM before any remote stroke");
    r.remote_stroke_start(brush("p", "big", "L", "#ff0000", 40.0));
    let mut pts = Vec::new();
    for row in 0..16 {
        let y = 128.0 + 256.0 * row as f32;
        let (a, b) = if row % 2 == 0 { (0.0, 4095.0) } else { (4095.0, 0.0) };
        pts.extend(line(a, b, y, 17));
    }
    r.remote_stroke_chunk("p", "big", &pts);
    let drafts = r.remote_drafts();
    assert!(drafts.tile_count() >= 256, "every tile row covered: {}", drafts.tile_count());
    assert!(drafts.tile_count() > 128, "no 128-tile ceiling any more");
    let pages = drafts.page_count();
    assert_eq!(pages, drafts.tile_count().div_ceil(DRAFT_PAGE_LAYERS as usize));
    assert!(drafts.allocated_vram_bytes() >= pages as u64 * 8 * 1024 * 1024);
    let rev = drafts.revision();

    r.remote_stroke_dispose("p", "big");
    assert!(r.remote_drafts().revision() > rev);
    assert_eq!(r.remote_drafts().page_count(), 0, "pages freed as soon as they empty");
    r.remote_peer_dispose("p");
    assert_eq!(r.remote_drafts().allocated_vram_bytes(), 0, "VRAM fully released");
}

#[test]
fn gpu_compositing_respects_z_order_eraser_alpha_lock_and_visibility() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut r) = headless(W, H, W, H) else {
        return;
    };
    for caching in [true, false] {
        let (mut doc, low, top) = two_layer_doc(if caching { "gpu-cached" } else { "gpu-direct" });
        fill(&mut doc, &low, 0, 0, W, H, [0, 200, 0, 255]);
        fill(&mut doc, &top, 64, 64, 128, 128, [0, 0, 255, 255]);
        let base = gpu_render(&mut r, &doc, caching);
        assert!(near(gpx(&base, 128, 128), [0, 0, 255]));
        assert!(near(gpx(&base, 30, 128), [0, 200, 0]));

        // 1. Draft on the lower (active) layer stays under the upper layer.
        r.remote_stroke_start(brush("p", "s1", &low, "#ff0000", 30.0));
        r.remote_stroke_chunk("p", "s1", &line(10.0, 246.0, 128.0, 20));
        let px = gpu_render(&mut r, &doc, caching);
        assert!(near(gpx(&px, 128, 128), [0, 0, 255]), "caching={caching}: covered by top layer, got {:?}", gpx(&px, 128, 128));
        assert!(near(gpx(&px, 30, 128), [255, 0, 0]), "caching={caching}: visible beside it, got {:?}", gpx(&px, 30, 128));
        r.remote_strokes_handoff(&[("p".to_string(), "s1".to_string())]);
        let px = gpu_render(&mut r, &doc, caching);
        assert!(near(gpx(&px, 30, 128), [0, 200, 0]), "caching={caching}: handoff removes the draft");

        // 2. Draft on the upper (non-active, cached-slice) layer is drawn above the lower one.
        r.remote_stroke_start(brush("p", "s2", &top, "#ff0000", 30.0));
        r.remote_stroke_chunk("p", "s2", &line(10.0, 246.0, 128.0, 20));
        let px = gpu_render(&mut r, &doc, caching);
        assert!(near(gpx(&px, 128, 128), [255, 0, 0]), "caching={caching}: {:?}", gpx(&px, 128, 128));
        r.remote_stroke_dispose("p", "s2");
        let px = gpu_render(&mut r, &doc, caching);
        assert!(near(gpx(&px, 128, 128), [0, 0, 255]), "caching={caching}: dispose drops the draft; the next draft must not reuse a stale surface -> {:?}", gpx(&px, 128, 128));

        // 3. Eraser on the upper layer: reveals the green layer, not white; lower untouched.
        let mut e = brush("p", "s3", &top, "#ffffff", 30.0);
        e.is_eraser = true;
        r.remote_stroke_start(e);
        r.remote_stroke_chunk("p", "s3", &line(10.0, 246.0, 128.0, 20));
        let px = gpu_render(&mut r, &doc, caching);
        assert!(near(gpx(&px, 128, 128), [0, 200, 0]), "caching={caching}: eraser -> {:?}", gpx(&px, 128, 128));
        assert!(near(gpx(&px, 30, 128), [0, 200, 0]), "caching={caching}: lower layer untouched");
        assert!(near(gpx(&px, 128, 80), [0, 0, 255]));
        r.remote_stroke_dispose("p", "s3");

        // 4. Alpha-locked upper layer: recolors inside the square only.
        doc.layer_mut(&top).unwrap().meta.alpha_locked = Some(true);
        r.remote_stroke_start(brush("p", "s4", &top, "#ff0000", 30.0));
        r.remote_stroke_chunk("p", "s4", &line(10.0, 246.0, 128.0, 20));
        let px = gpu_render(&mut r, &doc, caching);
        assert!(near(gpx(&px, 128, 128), [255, 0, 0]), "caching={caching}: atop -> {:?}", gpx(&px, 128, 128));
        assert!(near(gpx(&px, 30, 128), [0, 200, 0]), "caching={caching}: nothing outside locked alpha");
        r.remote_stroke_dispose("p", "s4");
        doc.layer_mut(&top).unwrap().meta.alpha_locked = Some(false);

        // 5. Hidden layer: no draft.
        doc.layer_mut(&top).unwrap().meta.visible = false;
        r.remote_stroke_start(brush("p", "s5", &top, "#ff0000", 30.0));
        r.remote_stroke_chunk("p", "s5", &line(10.0, 246.0, 128.0, 20));
        let px = gpu_render(&mut r, &doc, caching);
        assert!(near(gpx(&px, 30, 128), [0, 200, 0]), "caching={caching}: hidden layer draws nothing");
        r.remote_peer_dispose("p");
    }
}

// ----------------------------------------------------------------------------
// Author side: live stroke events
// ----------------------------------------------------------------------------

fn spawn_cpu_engine(collab: bool) -> (EngineHandle, InputProducers) {
    let (handle, producers) = EngineHandle::spawn(
        SurfaceTarget::Headless {
            width: 512,
            height: 512,
        },
        EngineConfig {
            doc_width: 512,
            doc_height: 512,
            gpu_preferences: GpuInitPreferences {
                force_cpu_renderer: true,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .expect("CPU renderer must start");
    {
        let docs = handle.documents();
        let mut mgr = docs.write();
        mgr.create_document(
            "live-doc",
            "Live Doc",
            CanvasDimensions {
                width: 512,
                height: 512,
                dpi: 72,
            },
            CanvasColorMode::Color,
            "#ffffff",
            60.0,
        );
    }
    handle.send_command(EngineCommand::SyncActiveDocument);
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
    handle.send_command(EngineCommand::SetFullBrushConfig(Box::new(NativeBrushConfig {
        fg_color: [0.95, 0.1, 0.1],
        size: 24.0,
        hardness: 1.0,
        spacing: 0.15,
        stabilization: 0.0,
        smoothing: false,
        post_correction: 0,
        ..Default::default()
    })));
    handle.send_command(EngineCommand::SetCollabPointsEnabled(collab));
    std::thread::sleep(Duration::from_millis(60));
    (handle, producers)
}

fn push_stroke(producers: &mut InputProducers, y: f32, lift: bool) {
    let t0 = clock::now_ms();
    for i in 0..=24 {
        let phase = if i == 0 {
            1
        } else if i == 24 && lift {
            3
        } else {
            2
        };
        assert!(producers.wintab.push(NativeInputSample {
            phys_x: 40.0 + i as f32 * 16.0,
            phys_y: y,
            pressure: if phase == 3 { 0.0 } else { 0.9 },
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            timestamp_ms: t0 + i as f64 * 4.0,
            buttons: if phase == 3 { 0 } else { 1 },
            phase,
            backend: 1,
        }));
    }
}

/// Collects events until `done` returns true or the timeout passes.
fn collect_until(handle: &EngineHandle, timeout: Duration, mut done: impl FnMut(&[EngineEvent]) -> bool) -> Vec<EngineEvent> {
    let deadline = Instant::now() + timeout;
    let mut out = Vec::new();
    while Instant::now() < deadline {
        out.extend(handle.events().try_iter());
        if done(&out) {
            break;
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    out
}

#[test]
fn author_streams_start_chunks_and_commit_with_the_same_stroke_id() {
    let (handle, mut producers) = spawn_cpu_engine(true);
    for _ in handle.events().try_iter() {}
    push_stroke(&mut producers, 200.0, true);
    let evs = collect_until(&handle, Duration::from_secs(5), |e| {
        e.iter().any(|ev| matches!(ev, EngineEvent::StrokeCommitted { .. }))
    });
    let start = evs.iter().find_map(|e| match e {
        EngineEvent::CollabLiveStrokeStart { stroke_id, first_point, layer_id, .. } => {
            Some((stroke_id.clone(), *first_point, layer_id.clone()))
        }
        _ => None,
    });
    let (sid, first, layer) = start.expect("CollabLiveStrokeStart must be emitted");
    assert!(sid.starts_with("stroke-"));
    assert!(first.x.is_finite() && (first.y - 200.0).abs() < 2.0);
    let chunk_pts: usize = evs
        .iter()
        .filter_map(|e| match e {
            EngineEvent::CollabLiveStrokeChunk { stroke_id, points, .. } if *stroke_id == sid => Some(points.len()),
            _ => None,
        })
        .sum();
    assert!(chunk_pts >= 8, "stabilized points are streamed (got {chunk_pts})");
    let max_x = evs
        .iter()
        .filter_map(|e| match e {
            EngineEvent::CollabLiveStrokeChunk { points, .. } => points.iter().map(|p| p.x).reduce(f32::max),
            _ => None,
        })
        .fold(0.0f32, f32::max);
    assert!(max_x > 380.0, "the tail is flushed before the commit (max x {max_x})");
    let committed = evs.iter().find_map(|e| match e {
        EngineEvent::StrokeCommitted { stroke_id, layer_id, .. } => Some((stroke_id.clone(), layer_id.clone())),
        _ => None,
    });
    assert_eq!(committed, Some((sid.clone(), layer)), "commit carries the announced id");
    // Every chunk precedes the commit; no cancel for a committed stroke.
    let commit_pos = evs.iter().position(|e| matches!(e, EngineEvent::StrokeCommitted { .. })).unwrap();
    assert!(!evs[commit_pos..].iter().any(|e| matches!(e, EngineEvent::CollabLiveStrokeChunk { .. })));
    assert!(!evs.iter().any(|e| matches!(e, EngineEvent::CollabLiveStrokeCancel { .. })));
    handle.shutdown();
}

#[test]
fn author_cancel_is_announced_and_nothing_streams_without_collab() {
    let (handle, mut producers) = spawn_cpu_engine(true);
    for _ in handle.events().try_iter() {}
    push_stroke(&mut producers, 300.0, false);
    let evs = collect_until(&handle, Duration::from_secs(3), |e| {
        e.iter().any(|ev| matches!(ev, EngineEvent::CollabLiveStrokeStart { .. }))
    });
    let sid = evs
        .iter()
        .find_map(|e| match e {
            EngineEvent::CollabLiveStrokeStart { stroke_id, .. } => Some(stroke_id.clone()),
            _ => None,
        })
        .expect("start");
    handle.barrier_flush_active_stroke(false);
    let evs = collect_until(&handle, Duration::from_secs(3), |e| {
        e.iter().any(|ev| matches!(ev, EngineEvent::CollabLiveStrokeCancel { .. }))
    });
    let cancelled = evs.iter().find_map(|e| match e {
        EngineEvent::CollabLiveStrokeCancel { stroke_id, .. } => Some(stroke_id.clone()),
        _ => None,
    });
    assert_eq!(cancelled, Some(sid));
    assert!(!evs.iter().any(|e| matches!(e, EngineEvent::StrokeCommitted { .. })));
    handle.shutdown();

    let (handle, mut producers) = spawn_cpu_engine(false);
    for _ in handle.events().try_iter() {}
    push_stroke(&mut producers, 200.0, true);
    let evs = collect_until(&handle, Duration::from_secs(5), |e| {
        e.iter().any(|ev| matches!(ev, EngineEvent::StrokeCommitted { .. }))
    });
    assert!(evs.iter().any(|e| matches!(e, EngineEvent::StrokeCommitted { .. })));
    assert!(!evs.iter().any(|e| matches!(
        e,
        EngineEvent::CollabLiveStrokeStart { .. }
            | EngineEvent::CollabLiveStrokeChunk { .. }
            | EngineEvent::CollabLiveStrokeCancel { .. }
    )), "no live events outside a collaboration session");
    handle.shutdown();
}


/// While a layer is being transformed the peers' tiles for it wait, so their finished strokes
/// stay on screen as drafts until the tool lets go.
#[test]
fn finished_strokes_stay_visible_while_a_modal_tool_has_the_layer() {
    use crate::collab::LayerHold;
    let done = |s: &str| ("p".to_string(), s.to_string());
    let mut m = CpuRemoteDraftManager::new();
    let hold = LayerHold::new("doc-held-draft", vec!["held-draft-layer".to_string()]);
    for (s, layer) in [("s1", "held-draft-layer"), ("s2", "free-draft-layer")] {
        m.start_stroke(brush("p", s, layer, "#ff0000", 16.0));
        m.push_chunk("p", s, &line(10.0, 100.0, 20.0, 5));
        m.finish_stroke("p", s);
    }
    m.hand_off(&[done("s1"), done("s2")]);
    assert!(m.layer_has_drafts("held-draft-layer"));
    assert!(!m.layer_has_drafts("free-draft-layer"));
    let later = Instant::now() + Duration::from_secs(600);
    assert!(!m.expire_stale(later), "a long transform does not hide it");
    drop(hold);
    m.hand_off(&[]);
    assert_eq!(m.active_session_count(), 0);
}

#[test]
fn gpu_transform_preview_shows_peers_strokes_on_the_layer() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some(mut r) = headless(W, H, W, H) else {
        return;
    };
    for opacity in [1.0f32, 0.5] {
        let (mut doc, low, top) = two_layer_doc("gpu-transform-draft");
        fill(&mut doc, &low, 0, 0, W, H, [255, 255, 255, 255]);
        fill(&mut doc, &top, 64, 64, 128, 128, [0, 0, 255, 255]);
        doc.layer_mut(&top).unwrap().meta.opacity = opacity;
        doc.active_layer_id = Some(top.clone());
        r.transform_begin(&mut doc, crate::tools::TransformMode::Affine, None, None)
            .expect("transform begins");
        r.remote_stroke_start(brush("p", "s", &top, "#ff0000", 30.0));
        r.remote_stroke_chunk("p", "s", &line(10.0, 246.0, 128.0, 20));
        r.remote_stroke_finish("p", "s");
        r.remote_strokes_handoff(&[("p".to_string(), "s".to_string())]);
        let px = gpu_render(&mut r, &doc, true);
        let beside = gpx(&px, 30, 128);
        let expected = if opacity == 1.0 { [255, 0, 0] } else { [255, 128, 128] };
        assert!(near(beside, expected), "opacity {opacity}: {beside:?}");
        assert!(gpx(&px, 128, 128)[0] > 100, "over the artwork: {:?}", gpx(&px, 128, 128));
        assert!(near(gpx(&px, 30, 30), [255, 255, 255]));
        r.transform_cancel(Some(&mut doc));
        r.remote_strokes_handoff(&[]);
        let px = gpu_render(&mut r, &doc, true);
        assert!(near(gpx(&px, 30, 128), [255, 255, 255]), "gone once its tiles may land");
    }
}
