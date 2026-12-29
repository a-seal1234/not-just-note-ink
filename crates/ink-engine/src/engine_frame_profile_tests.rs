//! End-to-end live-stroke frame profiler (`#[ignore]`d). Run explicitly with
//! `cargo test -p ink-engine --release engine_frame_profile -- --ignored --nocapture --test-threads=1`.
//!
//! Spawns the real engine thread on a headless surface, loads a multi-layer 4K document,
//! feeds real-time 240 Hz pen input for a 2 s stroke per brush, and reports where each frame's
//! time goes (input processing, stamping, swapchain acquire, compositing+present, GPU, commit).
//!
//! Like the app, it runs the background shader prewarm and gives it `INK_PROF_PRE_SLEEP_MS`
//! (default 3000) before the first stroke; the warm-up stroke of each brush is reported too, so
//! shader-compile stalls on pen-down show up. `INK_PROF_NO_PREWARM=1` measures fully cold strokes.

use crate::brush::{CspSensorConfig, NativeBrushConfig};
use crate::clock;
use crate::document::{BlendMode, CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta};
use crate::engine::{EngineConfig, EngineHandle, EnginePerfStages};
use crate::ring::InputProducers;
use crate::tiles::RectI32;
use crate::types::{
    CameraState, EngineCommand, EngineEvent, NativeInputSample, SurfaceTarget, ViewportRect,
};
use std::time::{Duration, Instant};

const DOC_W: u32 = 3840;
const DOC_H: u32 = 2160;
fn env_u32(key: &str, default: u32) -> u32 {
    std::env::var(key).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}
fn view_w() -> u32 {
    env_u32("INK_PROF_VIEW_W", 2560)
}
fn view_h() -> u32 {
    env_u32("INK_PROF_VIEW_H", 1440)
}
fn layer_count() -> usize {
    env_u32("INK_PROF_LAYERS", 12) as usize
}
fn only_first_brush() -> bool {
    std::env::var("INK_PROF_QUICK").is_ok()
}

fn build_document() -> Document {
    let mut doc = Document::new_blank(
        "profile-doc",
        "profile-doc",
        CanvasDimensions {
            width: DOC_W,
            height: DOC_H,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "white",
        60.0,
        50,
    );
    // Painted layers with partial, non-solid coverage (defeats solid-tile dedup) and a mix of
    // blend modes so the compositor does real work under the live stroke.
    for i in 0..layer_count() {
        let mut meta = LayerNodeMeta::new_raster(format!("layer-{i}"), format!("Layer {i}"));
        meta.blend_mode = match i % 4 {
            1 => BlendMode::Multiply,
            2 => BlendMode::Screen,
            3 => BlendMode::Overlay,
            _ => BlendMode::Normal,
        };
        meta.opacity = 0.85;
        let meta = doc.add_layer(meta, None, true, false);
        let (rx, ry, rw, rh) = (
            (i as i32 * 211) % 1600,
            (i as i32 * 137) % 900,
            2200u32,
            1200u32,
        );
        let mut px = vec![0u8; (rw * rh * 4) as usize];
        for y in 0..rh {
            for x in 0..rw {
                let o = ((y * rw + x) * 4) as usize;
                let n = (x.wrapping_mul(2_654_435_761).wrapping_add(y.wrapping_mul(40_503)) >> 13) as u8;
                px[o] = (x / 9) as u8 ^ n;
                px[o + 1] = (y / 5) as u8;
                px[o + 2] = (i as u8).wrapping_mul(37) ^ (n >> 2);
                px[o + 3] = 120 + (n >> 2);
            }
        }
        let layer = doc.layer_mut(&meta.id).expect("profile layer");
        let _ = layer.grid.write_rgba8_rect(
            &px,
            RectI32 {
                x: rx,
                y: ry,
                width: rw,
                height: rh,
            },
            0,
            None,
        );
    }
    doc
}

fn spawn_engine() -> Option<(EngineHandle, InputProducers)> {
    let (handle, producers) = EngineHandle::spawn(
        SurfaceTarget::Headless {
            width: view_w(),
            height: view_h(),
        },
        EngineConfig {
            doc_width: DOC_W,
            doc_height: DOC_H,
            // `INK_PROF_WARP=1` profiles the CPU-only WARP adapter that very low-end PCs without
            // a working DX12 GPU driver fall back to.
            gpu_preferences: crate::types::GpuInitPreferences {
                force_software_adapter: std::env::var("INK_PROF_WARP").is_ok(),
                ..Default::default()
            },
            prewarm_headless: std::env::var_os("INK_PROF_NO_PREWARM").is_none(),
            ..Default::default()
        },
    )
    .ok()?;
    {
        let docs = handle.documents();
        let mut mgr = docs.write();
        mgr.insert_and_activate(build_document());
    }
    handle.send_command(EngineCommand::SetVisible(true));
    handle.send_command(EngineCommand::SetViewport(ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: view_w(),
        height_px: view_h(),
        dpr: 1.0,
    }));
    handle.send_command(EngineCommand::SetCamera(CameraState {
        pan_x: view_w() as f32 * 0.5,
        pan_y: view_h() as f32 * 0.5,
        zoom: 0.62,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    }));
    handle.send_command(EngineCommand::SyncActiveDocument);
    std::thread::sleep(Duration::from_millis(u64::from(env_u32("INK_PROF_PRE_SLEEP_MS", 3000))));
    for _ in handle.events().try_iter() {}
    Some((handle, producers))
}

fn sample(t_ms: f64, x: f32, y: f32, pressure: f32, phase: u8) -> NativeInputSample {
    NativeInputSample {
        phys_x: x,
        phys_y: y,
        pressure,
        tilt_x: 0.0,
        tilt_y: 0.0,
        twist: 0.0,
        timestamp_ms: t_ms,
        buttons: if phase == 3 { 0 } else { 1 },
        phase,
        backend: 1,
    }
}

/// Plays one 2 s stroke at 240 Hz (delivered in 2-sample packets every ~8.3 ms, like WinTab).
fn play_stroke(handle: &EngineHandle, producers: &mut InputProducers) -> bool {
    // `INK_PROF_SAMPLES=4800` plays a 20 s stroke to check per-frame cost stays flat over long strokes.
    let samples_env = env_u32("INK_PROF_SAMPLES", 480).max(4) as usize;
    #[allow(non_snake_case)]
    let SAMPLES: usize = samples_env;
    let start = Instant::now();
    let t0 = clock::now_ms();
    let pos = |i: usize| {
        let t = i as f32 / (SAMPLES - 1) as f32;
        let (vw, vh) = (view_w() as f32, view_h() as f32);
        let x = vw * (0.12 + t * 0.76);
        let y = vh * 0.5 + (t * std::f32::consts::TAU * 1.5).sin() * vh * 0.32;
        let p = 0.35 + 0.55 * (t * 19.0).sin().abs();
        (x, y, p)
    };
    let (x0, y0, p0) = pos(0);
    producers.wintab.push_batch(&[sample(t0, x0, y0, p0, 1)]);
    let mut i = 1;
    while i < SAMPLES {
        let due = Duration::from_micros((i as u64) * 4167);
        while start.elapsed() < due {
            std::hint::spin_loop();
        }
        let mut batch = Vec::with_capacity(2);
        for k in i..(i + 2).min(SAMPLES) {
            let (x, y, p) = pos(k);
            batch.push(sample(t0 + k as f64 * 4.167, x, y, p, 2));
        }
        producers.wintab.push_batch(&batch);
        i += 2;
    }
    let (x, y, _) = pos(SAMPLES - 1);
    producers
        .wintab
        .push_batch(&[sample(t0 + SAMPLES as f64 * 4.167, x, y, 0.0, 3)]);
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        for ev in handle.events().try_iter() {
            if matches!(ev, EngineEvent::StrokeCommitted { .. }) {
                return true;
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    false
}

fn report(label: &str, s: &EnginePerfStages, i2p_ms: f32) {
    let f = s.frames.max(1) as f64;
    let ms = |ns: u64| ns as f64 / 1e6;
    println!(
        "[frame-profile] {label:<34} frames={:>4}  per-frame ms: input={:.3} stamp={:.3} acquire={:.3} \
         composite+present={:.3} (cpu-encode={:.3}) gpu={:.3}  | max frame={:.2} ms (#{}) >16.7ms={}  commit={:.2} ms          (readback={:.2} apply={:.2} mipmaps={:.2})  i2p={:.1} ms",
        s.frames,
        ms(s.ns_input) / f,
        ms(s.ns_stroke_flush) / f,
        ms(s.ns_acquire) / f,
        ms(s.ns_render) / f,
        ms(s.ns_composite_encode) / f,
        ms(s.ns_gpu_wait) / f,
        ms(s.ns_frame_max),
        s.max_frame_index,
        s.frames_over_16ms,
        ms(s.ns_commit) / s.commits.max(1) as f64,
        ms(s.ns_commit_readback) / s.commits.max(1) as f64,
        ms(s.ns_commit_apply) / s.commits.max(1) as f64,
        ms(s.ns_commit_mipmaps) / s.commits.max(1) as f64,
        i2p_ms,
    );
}

/// Plays one short, fast stroke (`len` px in about 60 ms) and waits for its commit. Returns the
/// time from the pen lift to the commit.
fn play_hatch(handle: &EngineHandle, producers: &mut InputProducers, x: f32, y: f32, len: f32) -> Option<f64> {
    const SAMPLES: usize = 15;
    let start = Instant::now();
    let t0 = clock::now_ms();
    for i in 0..SAMPLES {
        while start.elapsed() < Duration::from_micros(i as u64 * 4167) {
            std::hint::spin_loop();
        }
        let t = i as f32 / (SAMPLES - 1) as f32;
        let phase = if i == 0 { 1 } else if i == SAMPLES - 1 { 3 } else { 2 };
        let p = if phase == 3 { 0.0 } else { 0.3 + 0.5 * (t * 3.1).sin() };
        producers.wintab.push_batch(&[sample(t0 + i as f64 * 4.167, x + len * t, y - len * t, p, phase)]);
    }
    let lifted = Instant::now();
    while lifted.elapsed() < Duration::from_secs(10) {
        if handle.events().try_iter().any(|ev| matches!(ev, EngineEvent::StrokeCommitted { .. })) {
            return Some(lifted.elapsed().as_secs_f64() * 1000.0);
        }
        std::hint::spin_loop();
    }
    None
}

/// Quick hatching, where a slow pen-up delays the start of the next line.
#[test]
#[ignore]
fn engine_frame_profile_hatching() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some((handle, mut producers)) = spawn_engine() else {
        return;
    };
    let base = NativeBrushConfig {
        fg_color: [0.08, 0.1, 0.2],
        size: 10.0,
        hardness: 0.95,
        spacing: 0.1,
        ..Default::default()
    };
    let pressure = NativeBrushConfig {
        size_sensor: Some(CspSensorConfig {
            use_pressure: true,
            ..Default::default()
        }),
        post_correction: 5,
        ..base.clone()
    };
    let pencil = NativeBrushConfig {
        tip_key: Some("tip:pencil-6b-8b".to_string()),
        paper_texture_key: Some("rough-pastel".to_string()),
        paper_texture_apply_each_plot: true,
        ..base.clone()
    };
    let charcoal = NativeBrushConfig {
        size: 40.0,
        tip_key: Some("tip:academic-charcoal-stick-256".to_string()),
        paper_texture_key: Some("canvas-weave".to_string()),
        paper_texture_apply_each_plot: true,
        ..base.clone()
    };
    let brushes = [
        ("plain pen", base),
        ("pressure pen + post correction", pressure),
        ("pencil on paper", pencil),
        ("charcoal on canvas", charcoal),
    ];
    for (name, brush) in brushes {
        handle.send_command(EngineCommand::SetFullBrushConfig(Box::new(brush)));
        // About the time it takes to go from the brush list to the canvas.
        std::thread::sleep(Duration::from_millis(400));
        let mut lifts = Vec::new();
        handle.reset_perf_stages();
        for i in 0..40 {
            if i == 1 {
                report(&format!("{name}: first line"), &handle.perf_stages(), 0.0);
                handle.reset_perf_stages();
            }
            let (x, y) = (600.0 + (i % 20) as f32 * 40.0, 700.0 + (i / 20) as f32 * 300.0);
            lifts.push(play_hatch(&handle, &mut producers, x, y, 220.0).expect("hatch commits"));
            std::thread::sleep(Duration::from_millis(40));
        }
        report(&format!("{name}: 39 lines"), &handle.perf_stages(), 0.0);
        let first = lifts.remove(0);
        lifts.sort_by(f64::total_cmp);
        println!(
            "[frame-profile] {name}: pen-up to commit first={first:.1} ms, median={:.1} ms, worst={:.1} ms",
            lifts[lifts.len() / 2],
            lifts[lifts.len() - 1]
        );
    }
}

/// Once the background prewarm is done, opening a document and drawing must not compile anything
/// on the render thread. A pipeline missing from the prewarm list froze the first stroke.
#[test]
fn test_first_strokes_compile_no_shaders_after_prewarm() {
    use std::sync::atomic::Ordering;
    let _dx12_guard = crate::lock_dx12_test();
    let done_before = crate::shader_stall::PREWARMS_DONE.load(Ordering::Acquire);
    let (handle, mut producers) = match EngineHandle::spawn(
        SurfaceTarget::Headless { width: 640, height: 480 },
        EngineConfig {
            doc_width: 1024,
            doc_height: 1024,
            prewarm_headless: true,
            ..Default::default()
        },
    ) {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("Skipping prewarm test (no GPU adapter): {err}");
            return;
        }
    };
    // WARP on Windows, Mesa llvmpipe on Linux (CI)
    let adapter = handle.diagnostics().adapter_name.clone();
    if ["Basic Render", "llvmpipe"].iter().any(|name| adapter.contains(name)) {
        eprintln!("Skipping prewarm test (software adapters skip the prewarm)");
        return;
    }
    let deadline = Instant::now() + crate::COLD_SHADER_TIMEOUT * 2;
    while crate::shader_stall::PREWARMS_DONE.load(Ordering::Acquire) == done_before {
        assert!(Instant::now() < deadline, "shader prewarm did not finish");
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = crate::shader_stall::take_stalls();

    let mut doc = Document::new_blank(
        "prewarm-doc",
        "prewarm-doc",
        CanvasDimensions { width: 1024, height: 1024, dpi: 72 },
        CanvasColorMode::Color,
        "white",
        60.0,
        20,
    );
    let mut lower = LayerNodeMeta::new_raster("lower".to_string(), "Lower".to_string());
    lower.blend_mode = BlendMode::Multiply;
    let lower = doc.add_layer(lower, None, true, false);
    let _ = doc.layer_mut(&lower.id).expect("lower layer").grid.write_rgba8_rect(
        &[90u8; 300 * 300 * 4],
        RectI32 { x: 100, y: 100, width: 300, height: 300 },
        0,
        None,
    );
    doc.add_layer(LayerNodeMeta::new_raster("top".to_string(), "Top".to_string()), None, true, false);
    handle.documents().write().insert_and_activate(doc);
    handle.send_command(EngineCommand::SetVisible(true));
    handle.send_command(EngineCommand::SetViewport(ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: 640,
        height_px: 480,
        dpr: 1.0,
    }));
    handle.send_command(EngineCommand::SetCamera(CameraState {
        pan_x: 320.0,
        pan_y: 240.0,
        zoom: 0.5,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    }));
    handle.send_command(EngineCommand::SyncActiveDocument);

    let brushes = [
        NativeBrushConfig { size: 12.0, ..Default::default() },
        NativeBrushConfig { size: 60.0, wet_edge: 0.6, ..Default::default() },
        NativeBrushConfig { size: 30.0, is_eraser: true, ..Default::default() },
    ];
    for brush in brushes {
        handle.send_command(EngineCommand::SetFullBrushConfig(Box::new(brush)));
        assert!(play_hatch(&handle, &mut producers, 220.0, 300.0, 120.0).is_some());
    }
    std::thread::sleep(Duration::from_millis(100));
    let stalls = crate::shader_stall::take_stalls();
    assert!(stalls.is_empty(), "compiled while drawing: {stalls:?}");
}

#[test]
#[ignore]
fn engine_frame_profile_live_strokes() {
    let _dx12_guard = crate::lock_dx12_test();
    let Some((handle, mut producers)) = spawn_engine() else {
        eprintln!("Skipping frame profile (no DX12 adapter)");
        return;
    };
    println!(
        "[frame-profile] adapter={} doc={DOC_W}x{DOC_H} layers={} viewport={}x{}",
        handle.diagnostics().adapter_name,
        layer_count(),
        view_w(),
        view_h()
    );

    let base = NativeBrushConfig {
        fg_color: [0.08, 0.1, 0.2],
        stabilization: 0.0,
        smoothing: false,
        post_correction: 0,
        ..Default::default()
    };
    let brushes: Vec<(&str, NativeBrushConfig)> = vec![
        (
            "hard pen 12px",
            NativeBrushConfig {
                size: 12.0,
                hardness: 0.95,
                spacing: 0.1,
                ..base.clone()
            },
        ),
        (
            "pencil 8px pressure-opacity",
            NativeBrushConfig {
                size: 8.0,
                hardness: 0.8,
                spacing: 0.08,
                opacity_sensor: Some(CspSensorConfig {
                    use_pressure: true,
                    pressure_min: 0.15,
                    ..Default::default()
                }),
                ..base.clone()
            },
        ),
        (
            "soft airbrush 400px",
            NativeBrushConfig {
                size: 400.0,
                hardness: 0.0,
                flow: 0.08,
                spacing: 0.06,
                ..base.clone()
            },
        ),
        (
            "watercolor wet-edge 140px",
            NativeBrushConfig {
                size: 140.0,
                hardness: 0.4,
                flow: 0.35,
                spacing: 0.1,
                wet_edge: 0.6,
                ..base.clone()
            },
        ),
    ];

    let brushes = if only_first_brush() { brushes[..1].to_vec() } else { brushes };
    let sync_modes: &[bool] = if only_first_brush() { &[false] } else { &[false, true] };
    for &gpu_sync in sync_modes {
        handle.set_gpu_sync_profiling(gpu_sync);
        for (name, brush) in &brushes {
            handle.send_command(EngineCommand::SetFullBrushConfig(Box::new(brush.clone())));
            std::thread::sleep(Duration::from_millis(50));
            // Warm-up stroke (pipelines, pools), then the measured stroke.
            handle.reset_perf_stages();
            let warm_ok = play_stroke(&handle, &mut producers);
            std::thread::sleep(Duration::from_millis(50));
            let label = format!(
                "{name} (warm-up{}{})",
                if gpu_sync { ", gpu-sync" } else { "" },
                if warm_ok { "" } else { ", no commit" }
            );
            let d = handle.diagnostics();
            report(&label, &handle.perf_stages(), d.input_to_present_ms);
            if std::env::var("INK_PROF_SHOW_WARMUP").is_ok() {
                println!(
                    "[frame-profile]   tiles resident={}/{} vram={:.0}/{:.0} MB cache hits={} rebuilds={} pool={:?}",
                    d.gpu_tiles_resident,
                    d.gpu_tiles_capacity,
                    d.gpu_vram_used_bytes as f64 / 1048576.0,
                    d.gpu_vram_budget_bytes as f64 / 1048576.0,
                    d.stack_cache_hits,
                    d.stack_cache_rebuilds,
                    handle.gpu_pool_stats()
                );
            }
            std::thread::sleep(Duration::from_millis(100));
            handle.reset_perf_stages();
            let ok = play_stroke(&handle, &mut producers);
            std::thread::sleep(Duration::from_millis(50));
            let stages = handle.perf_stages();
            let label = format!("{name}{}", if gpu_sync { " [gpu-sync]" } else { "" });
            if !ok {
                println!("[frame-profile] {label}: stroke did not commit within 10 s");
            }
            report(&label, &stages, handle.diagnostics().input_to_present_ms);
        }
    }
    handle.set_gpu_sync_profiling(false);
}

#[cfg(target_os = "windows")]
fn process_memory_mb() -> (f64, f64) {
    #[repr(C)]
    #[derive(Default)]
    struct ProcessMemoryCountersEx {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
        private_usage: usize,
    }
    extern "system" {
        fn GetCurrentProcess() -> *mut core::ffi::c_void;
        fn K32GetProcessMemoryInfo(
            process: *mut core::ffi::c_void,
            ppsmem_counters: *mut ProcessMemoryCountersEx,
            cb: u32,
        ) -> i32;
    }
    let mut pmc = ProcessMemoryCountersEx::default();
    pmc.cb = std::mem::size_of::<ProcessMemoryCountersEx>() as u32;
    let ok = unsafe {
        K32GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut pmc as *mut ProcessMemoryCountersEx,
            pmc.cb,
        )
    };
    if ok != 0 {
        (
            pmc.working_set_size as f64 / 1048576.0,
            pmc.private_usage as f64 / 1048576.0,
        )
    } else {
        (0.0, 0.0)
    }
}

#[cfg(not(target_os = "windows"))]
fn process_memory_mb() -> (f64, f64) {
    (0.0, 0.0)
}

fn build_large_document(doc_w: u32, doc_h: u32, layers: usize) -> Document {
    let mut doc = Document::new_blank(
        "stress-doc",
        "stress-doc",
        CanvasDimensions {
            width: doc_w,
            height: doc_h,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "white",
        60.0,
        50,
    );
    // Paint non-solid textured tiles across each layer (5120x5120 region per layer on 8192x8192)
    // to defeat solid-tile dedup and replicate a real multi-layer high-res artwork.
    let paint_w = (doc_w * 5 / 8).clamp(1024, doc_w);
    let paint_h = (doc_h * 5 / 8).clamp(1024, doc_h);
    // Build a single 256x256 tile template and stamp variations directly into tiles for fast setup.
    let tiles_x = paint_w.div_ceil(256) as i32;
    let tiles_y = paint_h.div_ceil(256) as i32;
    let mut base_tile = vec![0u8; 256 * 256 * 4];
    for y in 0..256u32 {
        for x in 0..256u32 {
            let o = ((y * 256 + x) * 4) as usize;
            let n = (x.wrapping_mul(2_654_435_761).wrapping_add(y.wrapping_mul(40_503)) >> 14) as u8;
            base_tile[o] = (x as u8) ^ n;
            base_tile[o + 1] = (y as u8).wrapping_add(n >> 1);
            base_tile[o + 2] = ((x ^ y) as u8).wrapping_add(n >> 2);
            base_tile[o + 3] = 160 + (n >> 2);
        }
    }
    for i in 0..layers {
        let mut meta = LayerNodeMeta::new_raster(format!("big-layer-{i}"), format!("Layer {i}"));
        meta.blend_mode = match i % 4 {
            1 => BlendMode::Multiply,
            2 => BlendMode::Screen,
            3 => BlendMode::Overlay,
            _ => BlendMode::Normal,
        };
        meta.opacity = 0.9;
        let meta = doc.add_layer(meta, None, true, false);
        let layer = doc.layer_mut(&meta.id).expect("stress layer");
        let ox = ((i as i32) * 2) % ((doc_w / 256) as i32 - tiles_x).max(1);
        let oy = ((i as i32) * 2) % ((doc_h / 256) as i32 - tiles_y).max(1);
        for ty in 0..tiles_y {
            for tx in 0..tiles_x {
                let mut buf = base_tile.clone();
                let seed = ((i as u8).wrapping_mul(41))
                    .wrapping_add((tx as u8).wrapping_mul(13))
                    .wrapping_add((ty as u8).wrapping_mul(29));
                // Tweak first pixel & periodic bytes so LZ4 sees realistic per-tile entropy
                buf[0] ^= seed;
                buf[1024] ^= seed.wrapping_mul(3);
                buf[8192] ^= seed.wrapping_mul(7);
                layer.grid.set_tile(
                    crate::tiles::TileCoord::new(ox + tx, oy + ty),
                    std::sync::Arc::new(crate::tiles::TileData::from_raw(
                        crate::tiles::TileFormat::Color32Bit,
                        crate::tiles::TileKind::Raster,
                        buf,
                    )),
                );
            }
        }
    }
    doc
}

fn log_memory(tag: &str, handle: &EngineHandle) {
    let (ws_mb, priv_mb) = process_memory_mb();
    let d = handle.diagnostics();
    let m = handle.documents().read().memory_stats();
    println!(
        "[stress-mem] {tag:<36} OS_WS={ws_mb:>7.1} MB  OS_PRIV={priv_mb:>7.1} MB | \
         GPU_VRAM={:>6.1}/{:>5.0} MB (tiles {}/{}) | \
         CPU_TILES raw={:>6.1} MB ({}) lz4={:>5.1} MB ({}) disk={} tiles",
        d.gpu_vram_used_bytes as f64 / 1048576.0,
        d.gpu_vram_budget_bytes as f64 / 1048576.0,
        d.gpu_tiles_resident,
        d.gpu_tiles_capacity,
        m.ram_raw_bytes as f64 / 1048576.0,
        m.raw_tile_count,
        m.ram_lz4_bytes as f64 / 1048576.0,
        m.lz4_tile_count,
        m.disk_paged_tiles,
    );
}

fn play_stroke_fast(
    handle: &EngineHandle,
    producers: &mut InputProducers,
    samples: usize,
    pass_idx: usize,
) -> bool {
    let start = Instant::now();
    let t0 = clock::now_ms();
    let (vw, vh) = (view_w() as f32, view_h() as f32);
    let y_shift = ((pass_idx % 5) as f32 - 2.0) * 0.08 * vh;
    let pos = |i: usize| {
        let t = i as f32 / (samples - 1).max(1) as f32;
        let x = vw * (0.10 + t * 0.80);
        let y = (vh * 0.5 + y_shift + (t * std::f32::consts::TAU * 1.25).sin() * vh * 0.25)
            .clamp(vh * 0.08, vh * 0.92);
        let p = 0.45 + 0.50 * (t * 11.0).sin().abs();
        (x, y, p)
    };
    let (x0, y0, p0) = pos(0);
    producers.wintab.push_batch(&[sample(t0, x0, y0, p0, 1)]);
    let mut i = 1;
    while i < samples {
        let due = Duration::from_micros((i as u64) * 4167);
        while start.elapsed() < due {
            std::hint::spin_loop();
        }
        let mut batch = Vec::with_capacity(2);
        for k in i..(i + 2).min(samples) {
            let (x, y, p) = pos(k);
            batch.push(sample(t0 + k as f64 * 4.167, x, y, p, 2));
        }
        producers.wintab.push_batch(&batch);
        i += 2;
    }
    let (x, y, _) = pos(samples - 1);
    producers
        .wintab
        .push_batch(&[sample(t0 + samples as f64 * 4.167, x, y, 0.0, 3)]);
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        for ev in handle.events().try_iter() {
            if matches!(ev, EngineEvent::StrokeCommitted { .. }) {
                return true;
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    false
}

/// Large-canvas (default 8192x8192, 6 painted layers) & huge-brush (1000-1500px)
/// performance + Windows process RAM / VRAM profiler (`#[ignore]`).
#[test]
#[ignore]
fn engine_large_canvas_brush_and_memory_profile() {
    let _dx12_guard = crate::lock_dx12_test();
    let doc_w = env_u32("INK_STRESS_DOC", 8192);
    let doc_h = doc_w;
    let layers = env_u32("INK_STRESS_LAYERS", 6) as usize;
    let vram_mb = u64::from(env_u32("INK_STRESS_VRAM_MB", 512));
    let idle_secs = u64::from(env_u32("INK_STRESS_IDLE_SECS", 23));

    let (ws0, priv0) = process_memory_mb();
    println!(
        "[stress-mem] pre-spawn                            OS_WS={ws0:>7.1} MB  OS_PRIV={priv0:>7.1} MB"
    );

    let mut mem_budget = crate::memory::MemoryBudgetConfig::default();
    mem_budget.vram_budget_bytes = vram_mb * 1024 * 1024;
    // Simulate a 16 GB machine with default 50% RAM slider (~8 GB)
    mem_budget.ram_budget_bytes = 8 * 1024 * 1024 * 1024;

    let Ok((handle, mut producers)) = EngineHandle::spawn(
        SurfaceTarget::Headless {
            width: view_w(),
            height: view_h(),
        },
        EngineConfig {
            doc_width: doc_w,
            doc_height: doc_h,
            memory_budget: mem_budget,
            prewarm_headless: true,
            ..Default::default()
        },
    ) else {
        eprintln!("Skipping stress profile (no DX12 adapter)");
        return;
    };

    println!(
        "[stress-prof] adapter={} doc={doc_w}x{doc_h} layers={layers} viewport={}x{} vram_budget={} MB",
        handle.diagnostics().adapter_name,
        view_w(),
        view_h(),
        vram_mb,
    );
    log_memory("after EngineHandle::spawn", &handle);

    {
        let docs = handle.documents();
        let mut mgr = docs.write();
        mgr.insert_and_activate(build_large_document(doc_w, doc_h, layers));
    }
    let fit_zoom = (view_w() as f32 / doc_w as f32)
        .min(view_h() as f32 / doc_h as f32)
        * 0.92;
    handle.send_command(EngineCommand::SetVisible(true));
    handle.send_command(EngineCommand::SetViewport(ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: view_w(),
        height_px: view_h(),
        dpr: 1.0,
    }));
    handle.send_command(EngineCommand::SetCamera(CameraState {
        pan_x: view_w() as f32 * 0.5,
        pan_y: view_h() as f32 * 0.5,
        zoom: fit_zoom,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    }));
    handle.send_command(EngineCommand::SyncActiveDocument);
    std::thread::sleep(Duration::from_millis(2500));
    for _ in handle.events().try_iter() {}
    log_memory("after 8K 6-layer load + render", &handle);

    let base = NativeBrushConfig {
        fg_color: [0.12, 0.24, 0.55],
        bg_color: [0.85, 0.32, 0.18],
        stabilization: 0.0,
        smoothing: false,
        post_correction: 0,
        ..Default::default()
    };

    let brushes: Vec<(&str, NativeBrushConfig)> = vec![
        (
            "stamp hw 1500px sp=0.06",
            NativeBrushConfig {
                size: 1500.0,
                hardness: 0.1,
                flow: 0.2,
                spacing: 0.06,
                ..base.clone()
            },
        ),
        (
            "stamp compute-op 1500px sp=0.06",
            NativeBrushConfig {
                size: 1500.0,
                hardness: 0.3,
                flow: 0.35,
                spacing: 0.06,
                opacity_sensor: Some(CspSensorConfig {
                    use_pressure: true,
                    pressure_min: 0.15,
                    ..Default::default()
                }),
                ..base.clone()
            },
        ),
        (
            "stamp wet+dual 1200px sp=0.08",
            NativeBrushConfig {
                size: 1200.0,
                hardness: 0.4,
                flow: 0.4,
                spacing: 0.08,
                wet_edge: 0.65,
                dual_brush: true,
                dual_brush_config: Some(crate::brush::CspDualBrushConfig {
                    enabled: true,
                    size: 600.0,
                    spacing: 0.12,
                    ..Default::default()
                }),
                ..base.clone()
            },
        ),
        (
            "color-mixing 1000px sp=0.08",
            NativeBrushConfig {
                size: 1000.0,
                hardness: 0.35,
                flow: 0.7,
                spacing: 0.08,
                color_mixing: true,
                perceptual_mixing: true,
                amount_of_paint: 0.75,
                density_of_paint: 0.8,
                color_stretch: 0.45,
                ..base.clone()
            },
        ),
        (
            "natural-paint bristle 1000px",
            NativeBrushConfig {
                size: 1000.0,
                hardness: 0.6,
                flow: 0.8,
                spacing: 0.08,
                render_mode: crate::brush::BrushRenderMode::BristleRibbon,
                color_mixing: true,
                perceptual_mixing: true,
                bristle: Some(crate::brush::BristleSettings {
                    count: 48,
                    ..Default::default()
                }),
                natural_paint: Some(crate::brush::NaturalPaintSettings {
                    enabled: true,
                    ..Default::default()
                }),
                impasto: Some(crate::brush::ImpastoSettings {
                    enabled: true,
                    ..Default::default()
                }),
                ..base.clone()
            },
        ),
        (
            "ribbon 1000px",
            NativeBrushConfig {
                size: 1000.0,
                hardness: 0.7,
                flow: 0.8,
                spacing: 0.08,
                is_ribbon: true,
                ..base.clone()
            },
        ),
    ];

    let samples = env_u32("INK_STRESS_SAMPLES", 240).max(16) as usize;
    let measure_warm = std::env::var_os("INK_STRESS_WARM").is_some();
    for (idx, (name, brush)) in brushes.iter().enumerate() {
        handle.send_command(EngineCommand::SetFullBrushConfig(Box::new(brush.clone())));
        std::thread::sleep(Duration::from_millis(40));
        handle.reset_perf_stages();
        let ok = play_stroke_fast(&handle, &mut producers, samples, idx);
        std::thread::sleep(Duration::from_millis(80));
        let stages = handle.perf_stages();
        let label = format!("{name}{}", if ok { "" } else { " [TIMEOUT]" });
        report(&label, &stages, handle.diagnostics().input_to_present_ms);
        if measure_warm {
            handle.reset_perf_stages();
            let ok2 = play_stroke_fast(&handle, &mut producers, samples, idx + 1);
            std::thread::sleep(Duration::from_millis(80));
            let stages2 = handle.perf_stages();
            let label2 = format!("{name} (warm){}", if ok2 { "" } else { " [TIMEOUT]" });
            report(&label2, &stages2, handle.diagnostics().input_to_present_ms);
        }
        log_memory(&format!("post-stroke: {name}"), &handle);
    }

    if idle_secs > 0 {
        let step1 = idle_secs.min(5);
        std::thread::sleep(Duration::from_secs(step1));
        log_memory(&format!("idle +{step1}s"), &handle);
        if idle_secs > step1 {
            std::thread::sleep(Duration::from_secs(idle_secs - step1));
            log_memory(&format!("idle +{idle_secs}s (post-trim)"), &handle);
        }
    }
}

/// Paints `layers` textured layers over a centered `paint_frac` region of a `doc_w×doc_h` canvas
/// (non-solid per-tile content so neither solid dedup nor LZ4 trivially collapses it).
fn build_centered_document(doc_w: u32, doc_h: u32, layers: usize, paint_frac: f32) -> Document {
    let mut doc = Document::new_blank(
        "big-doc",
        "big-doc",
        CanvasDimensions {
            width: doc_w,
            height: doc_h,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "white",
        60.0,
        50,
    );
    let paint_w = ((doc_w as f32 * paint_frac) as u32).clamp(256, doc_w);
    let paint_h = ((doc_h as f32 * paint_frac) as u32).clamp(256, doc_h);
    let tiles_x = paint_w.div_ceil(256) as i32;
    let tiles_y = paint_h.div_ceil(256) as i32;
    let ox = ((doc_w / 256) as i32 - tiles_x).max(0) / 2;
    let oy = ((doc_h / 256) as i32 - tiles_y).max(0) / 2;
    let mut base_tile = vec![0u8; 256 * 256 * 4];
    for y in 0..256u32 {
        for x in 0..256u32 {
            let o = ((y * 256 + x) * 4) as usize;
            let n = (x.wrapping_mul(2_654_435_761).wrapping_add(y.wrapping_mul(40_503)) >> 14) as u8;
            base_tile[o] = (x as u8) ^ n;
            base_tile[o + 1] = (y as u8).wrapping_add(n >> 1);
            base_tile[o + 2] = ((x ^ y) as u8).wrapping_add(n >> 2);
            base_tile[o + 3] = 160 + (n >> 2);
        }
    }
    for i in 0..layers {
        let mut meta = LayerNodeMeta::new_raster(format!("big-layer-{i}"), format!("Layer {i}"));
        meta.blend_mode = match i % 3 {
            1 => BlendMode::Multiply,
            2 => BlendMode::Overlay,
            _ => BlendMode::Normal,
        };
        meta.opacity = 0.9;
        let meta = doc.add_layer(meta, None, true, false);
        let layer = doc.layer_mut(&meta.id).expect("big layer");
        for ty in 0..tiles_y {
            for tx in 0..tiles_x {
                let mut buf = base_tile.clone();
                let seed = ((i as u8).wrapping_mul(41))
                    .wrapping_add((tx as u8).wrapping_mul(13))
                    .wrapping_add((ty as u8).wrapping_mul(29));
                buf[0] ^= seed;
                buf[1024] ^= seed.wrapping_mul(3);
                buf[8192] ^= seed.wrapping_mul(7);
                layer.grid.set_tile(
                    crate::tiles::TileCoord::new(ox + tx, oy + ty),
                    std::sync::Arc::new(crate::tiles::TileData::from_raw(
                        crate::tiles::TileFormat::Color32Bit,
                        crate::tiles::TileKind::Raster,
                        buf,
                    )),
                );
            }
        }
    }
    doc
}

/// Peak engine VRAM (bytes, engine's own allocation accounting) and process RAM (MB) seen while
/// `f` runs, sampled every 4 ms on a helper thread.
fn with_peak_sampler<R>(handle: &EngineHandle, f: impl FnOnce() -> R) -> (R, u64, f64, f64) {
    use std::sync::atomic::{AtomicBool, Ordering};
    let stop = AtomicBool::new(false);
    std::thread::scope(|s| {
        let sampler = s.spawn(|| {
            let (mut vram, mut ws, mut pv) = (0u64, 0f64, 0f64);
            while !stop.load(Ordering::Relaxed) {
                vram = vram.max(handle.diagnostics().total_allocated_vram_bytes);
                let (w, p) = process_memory_mb();
                ws = ws.max(w);
                pv = pv.max(p);
                std::thread::sleep(Duration::from_millis(4));
            }
            (vram, ws, pv)
        });
        let r = f();
        stop.store(true, Ordering::Relaxed);
        let (vram, ws, pv) = sampler.join().unwrap_or((0, 0.0, 0.0));
        (r, vram, ws, pv)
    })
}

/// 1000 px brush on a 20000×20000 canvas at 25% and 100% zoom: per-frame time, engine VRAM
/// (peak during the stroke and after idle) and process RAM. `#[ignore]`d; run with
/// `cargo test -p ink-engine --release engine_20k_brush_1000_profile -- --ignored --nocapture --test-threads=1`.
/// `INK_20K_DOC` overrides the canvas side, `INK_20K_LAYERS` the painted layer count.
#[test]
#[ignore]
fn engine_20k_brush_1000_profile() {
    let _dx12_guard = crate::lock_dx12_test();
    let doc_w = env_u32("INK_20K_DOC", 20000);
    let doc_h = doc_w;
    let layers = env_u32("INK_20K_LAYERS", 3) as usize;
    let samples = env_u32("INK_20K_SAMPLES", 480).max(16) as usize;

    let mut mem_budget = crate::memory::MemoryBudgetConfig::default();
    mem_budget.vram_budget_bytes = u64::from(env_u32("INK_20K_VRAM_MB", 512)) * 1024 * 1024;
    mem_budget.ram_budget_bytes = 4 * 1024 * 1024 * 1024;

    let Ok((handle, mut producers)) = EngineHandle::spawn(
        SurfaceTarget::Headless {
            width: view_w(),
            height: view_h(),
        },
        EngineConfig {
            doc_width: doc_w,
            doc_height: doc_h,
            memory_budget: mem_budget,
            prewarm_headless: true,
            ..Default::default()
        },
    ) else {
        eprintln!("Skipping 20K profile (no DX12 adapter)");
        return;
    };
    {
        let docs = handle.documents();
        let mut mgr = docs.write();
        mgr.insert_and_activate(build_centered_document(doc_w, doc_h, layers, 0.4));
    }
    handle.send_command(EngineCommand::SetVisible(true));
    handle.send_command(EngineCommand::SetViewport(ViewportRect {
        x_px: 0,
        y_px: 0,
        width_px: view_w(),
        height_px: view_h(),
        dpr: 1.0,
    }));
    handle.send_command(EngineCommand::SyncActiveDocument);
    println!(
        "[20k] adapter={} doc={doc_w}x{doc_h} layers={layers} viewport={}x{} vram_budget={} MB",
        handle.diagnostics().adapter_name,
        view_w(),
        view_h(),
        mem_budget.vram_budget_bytes / 1048576,
    );

    let brush = NativeBrushConfig {
        fg_color: [0.12, 0.24, 0.55],
        size: 1000.0,
        hardness: 0.5,
        flow: 0.6,
        spacing: 0.08,
        stabilization: 0.0,
        smoothing: false,
        post_correction: 0,
        ..Default::default()
    };
    handle.send_command(EngineCommand::SetFullBrushConfig(Box::new(brush)));

    // `INK_20K_ZOOMS=1.0,0.25` changes the zoom levels and their order (default 25% then 100%).
    let zooms: Vec<f32> = std::env::var("INK_20K_ZOOMS")
        .ok()
        .map(|v| v.split(',').filter_map(|z| z.trim().parse().ok()).collect())
        .filter(|z: &Vec<f32>| !z.is_empty())
        .unwrap_or_else(|| vec![0.25, 1.0]);
    for (zi, zoom) in zooms.into_iter().enumerate() {
        handle.send_command(EngineCommand::SetCamera(CameraState {
            pan_x: view_w() as f32 * 0.5,
            pan_y: view_h() as f32 * 0.5,
            zoom,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        }));
        std::thread::sleep(Duration::from_millis(2500));
        for _ in handle.events().try_iter() {}
        let (ws_view, priv_view) = process_memory_mb();
        let vram_view = handle.diagnostics().total_allocated_vram_bytes;
        let zoom_pct = (zoom * 100.0).round() as u32;
        println!(
            "[20k] zoom={zoom_pct:>3}% view settled: VRAM={:.1} MB  RAM ws={ws_view:.0} MB priv={priv_view:.0} MB",
            vram_view as f64 / 1048576.0
        );
        // Warm-up stroke (pipelines/pools), then two measured strokes.
        let _ = play_stroke_fast(&handle, &mut producers, samples, zi * 3);
        std::thread::sleep(Duration::from_millis(150));
        for pass in 1..=2 {
            handle.reset_perf_stages();
            let _ = crate::gpu_timing::take_report();
            let (ok, vram_peak, ws_peak, priv_peak) = with_peak_sampler(&handle, || {
                play_stroke_fast(&handle, &mut producers, samples, zi * 3 + pass)
            });
            std::thread::sleep(Duration::from_millis(80));
            let s = handle.perf_stages();
            let f = s.frames.max(1) as f64;
            let ms = |ns: u64| ns as f64 / 1e6;
            let frame_avg =
                (ms(s.ns_input) + ms(s.ns_stroke_flush) + ms(s.ns_acquire) + ms(s.ns_render)) / f;
            println!(
                "[20k] zoom={zoom_pct:>3}% stroke#{pass}{} frames={:>4} avg_frame={frame_avg:.2} ms \
                 (stamp={:.2} composite={:.2}) max={:.1} ms >16.7ms={} commit={:.1} ms | \
                 VRAM peak={:.1} MB | RAM peak ws={ws_peak:.0} MB priv={priv_peak:.0} MB",
                if ok { "" } else { " [TIMEOUT]" },
                s.frames,
                ms(s.ns_stroke_flush) / f,
                ms(s.ns_render) / f,
                ms(s.ns_frame_max),
                s.frames_over_16ms,
                ms(s.ns_commit) / s.commits.max(1) as f64,
                vram_peak as f64 / 1048576.0,
            );
            // `INK_PROF_GPU_PASSES=1`: GPU time per compositor section for this stroke.
            crate::gpu_timing::print_report(&format!("zoom={zoom_pct}% stroke#{pass}"));
        }
    }
    std::thread::sleep(Duration::from_secs(u64::from(env_u32("INK_20K_IDLE_SECS", 8))));
    // Nudge one frame so the diagnostics VRAM counter refreshes after idle trimming.
    handle.send_command(EngineCommand::SetCamera(CameraState {
        pan_x: view_w() as f32 * 0.5 + 1.0,
        pan_y: view_h() as f32 * 0.5,
        zoom: 1.0,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    }));
    std::thread::sleep(Duration::from_millis(500));
    let (ws, pv) = process_memory_mb();
    println!(
        "[20k] after idle: VRAM={:.1} MB  RAM ws={ws:.0} MB priv={pv:.0} MB",
        handle.diagnostics().total_allocated_vram_bytes as f64 / 1048576.0
    );
}
