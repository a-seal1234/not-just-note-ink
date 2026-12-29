//! End-to-end checks of the CPU compatibility renderer running inside the real engine thread
//! (`GpuInitPreferences::force_cpu_renderer`), plus an ignored frame-time profile.
//!
//! Profile: `cargo test -p ink-engine --lib cpu_viewport_frame_time_profile -- --ignored --nocapture`

use crate::brush::NativeBrushConfig;
use crate::clock;
use crate::compositor::{CompositorDisplayConfig, FlattenOptions};
use crate::cpu::viewport::{CpuViewParams, CpuViewportRenderer, SampleQuality};
use crate::document::{
    CanvasColorMode, CanvasDimensions, CelFolder, Document, DocumentManager, LayerNodeMeta,
};
use crate::engine::{EngineConfig, EngineHandle};
use crate::memory::{InMemoryScratchBackend, MemoryBudgetConfig};
use crate::ring::InputProducers;
use crate::tiles::{RectI32, TileCoord, TileData, TileFormat, TileKind, BYTES_32BIT, TILE_SIZE};
use crate::types::{
    CameraState, EngineCommand, EngineEvent, GpuInitPreferences, NativeInputSample, SurfaceTarget,
    ViewportRect,
};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn spawn_cpu_engine(doc_w: u32, doc_h: u32) -> (EngineHandle, InputProducers) {
    let (handle, producers) = EngineHandle::spawn(
        SurfaceTarget::Headless {
            width: doc_w,
            height: doc_h,
        },
        EngineConfig {
            doc_width: doc_w,
            doc_height: doc_h,
            gpu_preferences: GpuInitPreferences {
                force_cpu_renderer: true,
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .expect("CPU renderer must start without any GPU");
    {
        let docs = handle.documents();
        let mut mgr = docs.write();
        mgr.create_document(
            "cpu-doc",
            "CPU Doc",
            CanvasDimensions {
                width: doc_w,
                height: doc_h,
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
        width_px: doc_w,
        height_px: doc_h,
        dpr: 1.0,
    }));
    handle.send_command(EngineCommand::SetCamera(CameraState {
        pan_x: doc_w as f32 * 0.5,
        pan_y: doc_h as f32 * 0.5,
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
    std::thread::sleep(Duration::from_millis(60));
    (handle, producers)
}

fn push_samples(producers: &mut InputProducers, pts: &[(f32, f32, u8)]) {
    let t0 = clock::now_ms();
    for (i, &(x, y, phase)) in pts.iter().enumerate() {
        assert!(producers.wintab.push(NativeInputSample {
            phys_x: x,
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

fn horizontal_stroke(y: f32, lift: bool) -> Vec<(f32, f32, u8)> {
    (0..=8)
        .map(|i| {
            let phase = if i == 0 {
                1
            } else if i == 8 && lift {
                3
            } else {
                2
            };
            (60.0 + i as f32 * 20.0, y, phase)
        })
        .collect()
}

fn wait_for_commit(handle: &EngineHandle, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if handle
            .events()
            .try_iter()
            .any(|ev| matches!(ev, EngineEvent::StrokeCommitted { .. }))
        {
            return true;
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    false
}

fn active_pixel(handle: &EngineHandle, x: i32, y: i32) -> [u8; 4] {
    let docs = handle.documents();
    let mgr = docs.read();
    let doc = mgr.active_document().expect("active doc");
    let layer = doc.active_layer().expect("active layer");
    let rgba = layer
        .grid
        .read_rgba8_rect(RectI32::new(x, y, 1, 1), false, None)
        .expect("read pixel");
    [rgba[0], rgba[1], rgba[2], rgba[3]]
}

#[test]
fn cpu_engine_reports_software_adapter_and_presents_frames() {
    let (handle, _producers) = spawn_cpu_engine(256, 256);
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && handle.diagnostics().total_frames_rendered == 0 {
        std::thread::sleep(Duration::from_millis(10));
    }
    let diag = handle.diagnostics();
    assert_eq!(diag.backend, "CPU");
    assert!(
        diag.adapter_name.to_ascii_lowercase().contains("software"),
        "UI detects the light profile by 'software' in the adapter name: {}",
        diag.adapter_name
    );
    assert!(diag.total_frames_rendered > 0, "CPU renderer must present frames");
    handle.shutdown();
}

#[test]
fn drawing_on_an_empty_frame_adds_a_cel_to_its_folder() {
    let (handle, mut producers) = spawn_cpu_engine(512, 512);
    let first = {
        let docs = handle.documents();
        let mut mgr = docs.write();
        let doc = mgr.active_document_mut().unwrap();
        let first = doc.active_layer_id.clone().unwrap();
        doc.add_layer(LayerNodeMeta::new_raster("ink", "Ink"), Some(0), true, false);
        first
    };
    let folder = CelFolder { id: "cels".into(), name: "Cels".into(), members: vec![first.clone()] };
    let mut draw = |frame: u32, hidden: &str| {
        for _ in handle.events().try_iter() {}
        handle.send_command(EngineCommand::SetDisplayConfig(CompositorDisplayConfig {
            cel_visibility_overrides: [(hidden.to_string(), false)].into(),
            auto_create_cel_for_frame: Some(frame),
            auto_create_cel_folder: Some(folder.clone()),
            ..Default::default()
        }));
        std::thread::sleep(Duration::from_millis(60));
        push_samples(&mut producers, &horizontal_stroke(200.0, true));

        let deadline = Instant::now() + Duration::from_secs(5);
        let (mut cel, mut committed) = (None, false);
        while !committed && Instant::now() < deadline {
            for event in handle.events().try_iter() {
                match event {
                    EngineEvent::AutoCreatedCel { layer, folder, .. } => cel = Some((layer, folder)),
                    EngineEvent::StrokeCommitted { .. } => committed = true,
                    _ => {}
                }
            }
            std::thread::sleep(Duration::from_millis(8));
        }
        assert!(committed, "stroke must commit");
        let (layer, used) = cel.expect("a cel for the empty frame");
        assert_eq!(used.as_ref(), Some(&folder));
        assert_eq!(layer.parent_id.as_deref(), Some("cels"));
        assert_eq!(active_pixel(&handle, 140, 200)[3], 255);
        layer.id
    };
    let ids = || {
        let docs = handle.documents();
        let mgr = docs.read();
        let layers = &mgr.active_document().unwrap().layers;
        layers.iter().map(|l| l.meta.id.clone()).collect::<Vec<_>>()
    };

    handle.documents().write().active_document_mut().unwrap().active_layer_id = Some(first.clone());
    let second = draw(1, &first);
    let third = draw(2, &second);
    let expected = ["ink", "cels", third.as_str(), second.as_str(), first.as_str()];
    assert_eq!(ids()[..5], expected);

    // The stroke, then the cel together with the folder
    let undo = || handle.documents().write().active_document_mut().unwrap().undo();
    for _ in 0..4 {
        undo();
    }
    assert_eq!(ids()[..2], ["ink", first.as_str()]);
    handle.shutdown();
}

#[test]
fn cpu_engine_paints_round_brush_and_undoes() {
    let (handle, mut producers) = spawn_cpu_engine(512, 512);
    for _ in handle.events().try_iter() {}
    push_samples(&mut producers, &horizontal_stroke(200.0, true));
    assert!(wait_for_commit(&handle, Duration::from_secs(5)), "stroke must commit");
    let px = active_pixel(&handle, 140, 200);
    assert!(px[3] > 240 && px[0] > 220 && px[1] < 60, "red ink expected, got {px:?}");
    assert_eq!(active_pixel(&handle, 140, 260)[3], 0, "outside the 24 px brush");

    {
        let docs = handle.documents();
        let mut mgr = docs.write();
        let doc = mgr.active_document_mut().unwrap();
        doc.undo();
    }
    assert_eq!(active_pixel(&handle, 140, 200)[3], 0, "undo removes the stroke");
    handle.shutdown();
}

/// Free Transform in CPU mode through the real engine thread and its command channel
/// (what the UI does with `INK_ENGINE_BACKEND=cpu`): begin → update → commit → undo; Liquify
/// answers with the CPU-mode message the UI turns into a notice.
#[test]
fn cpu_engine_free_transform_moves_stroke_and_undoes() {
    use crate::tools::{TransformMode, TransformUpdatePayload};
    let (handle, mut producers) = spawn_cpu_engine(512, 512);
    for _ in handle.events().try_iter() {}
    push_samples(&mut producers, &horizontal_stroke(200.0, true));
    assert!(wait_for_commit(&handle, Duration::from_secs(5)), "stroke must commit");
    assert!(active_pixel(&handle, 140, 200)[3] > 240);

    let snap = handle
        .transform_begin(TransformMode::Affine, None)
        .expect("Free Transform must start in CPU mode");
    assert!(snap.source_bounds.width > 100 && snap.source_bounds.height >= 20);
    let mut affine = snap.affine;
    affine.y += 100.0;
    handle
        .transform_update(TransformUpdatePayload {
            mode: TransformMode::Affine,
            affine: Some(affine),
            corners: None,
            mesh: None,
            puppet_pins: None,
            cage: None,
        })
        .expect("update");
    // Dragging already shows the result in view (baked within the update's budget).
    assert!(active_pixel(&handle, 140, 300)[3] > 240, "moved ink is visible while dragging");
    let res = handle.transform_commit().expect("commit");
    assert!(res.modified);
    let moved = active_pixel(&handle, 140, 300);
    assert!(moved[3] > 240 && moved[0] > 220 && moved[1] < 60, "red ink moved down: {moved:?}");
    assert_eq!(active_pixel(&handle, 140, 200)[3], 0, "old place is empty");

    {
        let docs = handle.documents();
        let mut mgr = docs.write();
        mgr.active_document_mut().unwrap().undo();
    }
    assert!(active_pixel(&handle, 140, 200)[3] > 240, "undo puts the ink back");
    assert_eq!(active_pixel(&handle, 140, 300)[3], 0);

    let err = handle.liquify_begin(false, None).unwrap_err();
    assert!(err.contains("CPU compatibility mode"), "{err}");
    let err = handle.transform_begin(TransformMode::Mesh, None).unwrap_err();
    assert!(err.contains("CPU compatibility mode"), "{err}");
    handle.shutdown();
}

#[test]
fn cpu_engine_cancelled_stroke_restores_original_tiles() {
    let (handle, mut producers) = spawn_cpu_engine(512, 512);
    for _ in handle.events().try_iter() {}
    push_samples(&mut producers, &horizontal_stroke(300.0, false));
    // Let a few frames write the live stroke into the layer.
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && active_pixel(&handle, 120, 300)[3] == 0 {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(active_pixel(&handle, 120, 300)[3] > 0, "live stroke must be visible before pen-up");
    handle.barrier_flush_active_stroke(false);
    assert_eq!(active_pixel(&handle, 120, 300)[3], 0, "cancel must restore the original pixels");
    let history_len = {
        let docs = handle.documents();
        let mgr = docs.read();
        mgr.active_document().unwrap().history.snapshot().can_undo
    };
    assert!(!history_len, "a cancelled stroke records no history");
    handle.shutdown();
}

#[test]
fn cpu_engine_eraser_and_flatten_and_brush_preview() {
    let (handle, mut producers) = spawn_cpu_engine(512, 512);
    for _ in handle.events().try_iter() {}
    push_samples(&mut producers, &horizontal_stroke(200.0, true));
    assert!(wait_for_commit(&handle, Duration::from_secs(5)));

    let mut eraser = NativeBrushConfig {
        size: 40.0,
        hardness: 1.0,
        spacing: 0.15,
        stabilization: 0.0,
        smoothing: false,
        post_correction: 0,
        ..Default::default()
    };
    eraser.is_eraser = true;
    handle.send_command(EngineCommand::SetFullBrushConfig(Box::new(eraser)));
    std::thread::sleep(Duration::from_millis(30));
    push_samples(&mut producers, &horizontal_stroke(200.0, true));
    assert!(wait_for_commit(&handle, Duration::from_secs(5)));
    assert_eq!(active_pixel(&handle, 140, 200)[3], 0, "eraser clears the ink");

    let (w, h, rgba) = handle
        .render_document_flattened(
            None,
            FlattenOptions {
                max_dim: Some(64),
                fill_white_background: true,
                ..Default::default()
            },
        )
        .expect("CPU flatten");
    assert_eq!((w, h), (64, 64));
    assert_eq!(rgba.len(), 64 * 64 * 4);

    // A page that is not open needs the GPU renderer.
    let page = Document::new_blank(
        "page",
        "Page",
        CanvasDimensions { width: 64, height: 64, dpi: 72 },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        1,
    );
    let (tx, rx) = crossbeam_channel::bounded(1);
    handle.send_command(EngineCommand::RenderSnapshotFlattened {
        doc: Arc::new(page),
        options: FlattenOptions::default(),
        reply: tx,
    });
    let refused = rx.recv_timeout(Duration::from_secs(5)).expect("reply");
    assert!(refused.unwrap_err().contains("graphics card"));

    let (tx, rx) = crossbeam_channel::bounded(1);
    handle.send_command(EngineCommand::RenderBrushPreview {
        brush: Box::new(NativeBrushConfig::default()),
        width: 256,
        height: 64,
        reply: tx,
    });
    let (pw, ph, prgba) = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("reply")
        .expect("CPU brush preview");
    assert_eq!(prgba.len(), (pw * ph * 4) as usize);
    assert!(prgba.chunks_exact(4).any(|p| p[3] > 128));
    handle.shutdown();
}

#[test]
fn cpu_engine_flatten_shows_art_that_is_lifted_with_a_selection() {
    let (handle, _producers) = spawn_cpu_engine(512, 512);
    let red = [230, 30, 40, 255];
    let docs = handle.documents();
    let id = {
        let mut mgr = docs.write();
        let doc = mgr.active_document_mut().unwrap();
        let layer_id = doc.active_layer_id.clone().unwrap();
        let grid = &mut doc.layer_mut(&layer_id).unwrap().grid;
        grid.write_rgba8_rect(&red.repeat(100), RectI32::new(50, 50, 10, 10), 128, None).unwrap();
        doc.selection = Some(crate::selection::SparseSelectionMask::new_all(512, 512));
        crate::selection::ops::lift_floating_selection(doc, &layer_id, None).unwrap();
        let fl = doc.selection.as_ref().unwrap().floating.as_ref().unwrap();
        let (x, y) = (fl.x + 300, fl.y + 200);
        crate::selection::ops::move_floating_selection(doc, x, y);
        doc.id.clone()
    };
    let (w, _, rgba) = handle.render_document_flattened(Some(id), FlattenOptions::default()).unwrap();
    let at = |x: usize, y: usize| &rgba[4 * (y * w as usize + x)..][..4];
    assert_eq!(at(355, 255), red);
    assert_ne!(at(55, 55), red);
    handle.shutdown();
}

// ---------------------------------------------------------------------------------------------
// Frame-time profile (1080p viewport)
// ---------------------------------------------------------------------------------------------

fn painted_tile(seed: u32) -> Arc<TileData> {
    let mut raw = vec![0u8; BYTES_32BIT];
    for (i, px) in raw.chunks_exact_mut(4).enumerate() {
        let x = (i % TILE_SIZE) as u32;
        let y = (i / TILE_SIZE) as u32;
        let v = x.wrapping_mul(7).wrapping_add(y.wrapping_mul(13)).wrapping_add(seed);
        px[0] = (v & 0xFF) as u8;
        px[1] = ((v >> 3) & 0xFF) as u8;
        px[2] = ((x ^ y) & 0xFF) as u8;
        px[3] = if (x / 32 + y / 32) % 3 == 0 { 160 } else { 255 };
    }
    Arc::new(TileData::from_raw_auto_compact(TileFormat::Color32Bit, TileKind::Raster, raw))
}

/// Two painted layers over the white paper. Tiles share a handful of `Arc`s so a 20000 px
/// canvas fits in memory; the compositor still visits every tile.
fn make_profile_doc(size: u32) -> (DocumentManager, String, String) {
    let mut mgr = DocumentManager::new(MemoryBudgetConfig::default(), Arc::new(InMemoryScratchBackend::new()));
    mgr.create_document(
        "prof",
        "Profile",
        CanvasDimensions {
            width: size,
            height: size,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
    );
    let tiles: Vec<Arc<TileData>> = (0..4).map(|s| painted_tile(s * 977)).collect();
    let n = size.div_ceil(TILE_SIZE as u32) as i32;
    let doc = mgr.get_document_mut("prof").unwrap();
    let mut ids = Vec::new();
    for (li, name) in ["ink", "color"].iter().enumerate() {
        let meta = LayerNodeMeta::new_raster(name.to_string(), name.to_string());
        let added = doc.add_layer(meta, Some(0), true, true);
        let layer = doc.layer_mut(&added.id).unwrap();
        for ty in 0..n {
            for tx in 0..n {
                if (tx + ty + li as i32) % 5 == 4 {
                    continue; // leave some holes
                }
                let t = &tiles[((tx * 3 + ty + li as i32) % 4) as usize];
                layer.grid.set_tile(TileCoord::new(tx, ty), Arc::clone(t));
            }
        }
        ids.push(added.id);
    }
    (mgr, "prof".to_string(), ids[0].clone())
}

fn time_ms<F: FnMut()>(mut f: F) -> f64 {
    let t = Instant::now();
    f();
    t.elapsed().as_secs_f64() * 1000.0
}

fn profile_canvas(size: u32, zoom: f32) {
    let (mut mgr, doc_id, layer_id) = make_profile_doc(size);
    let (vw, vh) = (1920u32, 1080u32);
    let mut cam = CameraState {
        // `pan` = viewport CSS position of the document centre.
        pan_x: 960.0,
        pan_y: 540.0,
        zoom,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    };
    let params = |cam: CameraState, q: SampleQuality| CpuViewParams {
        camera: cam,
        width_px: vw,
        height_px: vh,
        dpr: 1.0,
        show_checkerboard: false,
        matte_rgb: [40, 40, 44],
        quality: q,
    };
    let mut r = CpuViewportRenderer::new();
    let mut first_stats = None;
    let first = time_ms(|| {
        first_stats = Some(r.render(mgr.get_document(&doc_id), None, &params(cam, SampleQuality::Smooth)));
    });
    let center_px = r.canvas[(vh as usize / 2) * vw as usize + vw as usize / 2];
    eprintln!("[cpu-profile]   first frame stats {:?}, center pixel {center_px:08X}", first_stats);
    let lod = r.last_lod();
    // Panning: the whole viewport moves, tile caches stay warm.
    let mut pan = Vec::new();
    for i in 0..30 {
        cam.pan_x += 7.0;
        cam.pan_y += if i % 2 == 0 { 3.0 } else { -3.0 };
        pan.push(time_ms(|| {
            r.render(mgr.get_document(&doc_id), None, &params(cam, SampleQuality::Fast));
        }));
    }
    let mut pan_smooth = Vec::new();
    for _ in 0..10 {
        cam.pan_x -= 5.0;
        pan_smooth.push(time_ms(|| {
            r.render(mgr.get_document(&doc_id), None, &params(cam, SampleQuality::Smooth));
        }));
    }
    // Zoom step (wheel): new scale, same LOD most of the time.
    let mut zoom_t = Vec::new();
    for i in 0..10 {
        let mut c = cam;
        c.zoom = zoom * (1.0 + 0.04 * (i % 5) as f32);
        zoom_t.push(time_ms(|| {
            r.render(mgr.get_document(&doc_id), None, &params(c, SampleQuality::Fast));
        }));
    }
    // Rotation.
    let mut rot = Vec::new();
    for i in 0..10 {
        let mut c = cam;
        c.rotation = 5.0 * i as f32;
        rot.push(time_ms(|| {
            r.render(mgr.get_document(&doc_id), None, &params(c, SampleQuality::Fast));
        }));
    }
    // Drawing: one tile under the brush changes per frame (camera still).
    r.render(mgr.get_document(&doc_id), None, &params(cam, SampleQuality::Smooth));
    let center = TileCoord::new(
        (size / 2) as i32 / TILE_SIZE as i32,
        (size / 2) as i32 / TILE_SIZE as i32,
    );
    let mut draw = Vec::new();
    for i in 0..20 {
        {
            let doc = mgr.get_document_mut(&doc_id).unwrap();
            let layer = doc.layer_mut(&layer_id).unwrap();
            layer.grid.set_tile(center, painted_tile(1000 + i));
        }
        let mut st = None;
        draw.push(time_ms(|| {
            st = Some(r.render(mgr.get_document(&doc_id), None, &params(cam, SampleQuality::Smooth)));
        }));
        if i == 0 {
            eprintln!("[cpu-profile]   draw frame stats {:?}", st);
        }
    }
    let avg = |v: &[f64]| v.iter().sum::<f64>() / v.len() as f64;
    let max = |v: &[f64]| v.iter().cloned().fold(0.0, f64::max);
    eprintln!(
        "[cpu-profile] canvas {size}px zoom {zoom:.3} (LOD {lod}), viewport 1920x1080: \
         first frame {first:.1} ms | pan fast avg {:.1} / max {:.1} ms | pan smooth avg {:.1} ms | \
         zoom avg {:.1} / max {:.1} ms | rotate avg {:.1} ms | draw (1 tile) avg {:.1} / max {:.1} ms | cache {} MiB",
        avg(&pan),
        max(&pan),
        avg(&pan_smooth),
        avg(&zoom_t),
        max(&zoom_t),
        avg(&rot),
        avg(&draw),
        max(&draw),
        r.cache_bytes() / (1024 * 1024)
    );
}

#[test]
#[ignore]
fn cpu_viewport_frame_time_profile() {
    eprintln!("[cpu-profile] rayon threads: {}", rayon::current_num_threads());
    // 4K canvas: 100 % and fit-to-screen.
    profile_canvas(4096, 1.0);
    profile_canvas(4096, 0.25);
    // 20000 px canvas zoomed out to fit, and at 100 %.
    profile_canvas(20000, 0.05);
    profile_canvas(20000, 1.0);
}

/// A peer's tile that lands while the pen is down must survive pen-up, and undo must take back
/// only the own stroke.
#[test]
fn cpu_engine_peer_tile_during_a_stroke_survives_commit_and_undo() {
    use crate::collab::{apply_room_tile, encode_tile_packet_for};
    let (handle, mut producers) = spawn_cpu_engine(256, 256);
    let docs = handle.documents();
    let lid = docs.read().get_document("cpu-doc").unwrap().active_layer_id.clone().unwrap();
    let pixel = |x: i32, y: i32| -> Vec<u8> {
        docs.read()
            .get_document("cpu-doc")
            .unwrap()
            .layer(&lid)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(x, y, 1, 1), false, None)
            .unwrap()
    };

    push_samples(&mut producers, &horizontal_stroke(60.0, false));
    std::thread::sleep(Duration::from_millis(150));
    assert!(pixel(140, 60)[0] > 200, "the live stroke is in the layer");

    // The peer's version of the same tile: a blue bar at the bottom, no red stroke.
    let c = TileCoord::new(0, 0);
    let mut raw = vec![0u8; BYTES_32BIT];
    raw[200 * TILE_SIZE * 4..230 * TILE_SIZE * 4]
        .as_chunks_mut::<4>()
        .0
        .fill([0, 0, 255, 255]);
    let peer = TileData::from_raw_auto_compact(TileFormat::Color32Bit, TileKind::Raster, raw);
    let pkt = encode_tile_packet_for(c, Some(&peer), TileFormat::Color32Bit, None).unwrap();
    {
        let mut mgr = docs.write();
        let doc = mgr.get_document_mut("cpu-doc").unwrap();
        apply_room_tile(doc, &lid, &pkt, 1, None).unwrap();
    }
    assert_eq!(pixel(100, 210), [0, 0, 255, 255]);
    assert!(pixel(140, 60)[0] > 200, "the stroke stays visible while drawing");

    push_samples(&mut producers, &[(220.0, 60.0, 2), (220.0, 60.0, 3)]);
    std::thread::sleep(Duration::from_millis(250));
    assert_eq!(pixel(100, 210), [0, 0, 255, 255], "pen-up erased the peer's stroke");
    assert!(pixel(140, 60)[0] > 200);

    docs.write().get_document_mut("cpu-doc").unwrap().undo();
    assert_eq!(pixel(100, 210), [0, 0, 255, 255], "undo erased the peer's stroke");
    assert_eq!(pixel(140, 60)[3], 0, "undo takes the own stroke back");
    handle.shutdown();
}
