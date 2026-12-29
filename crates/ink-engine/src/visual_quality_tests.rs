//! Regression tests for edge quality: textured tips, ribbons and layer masks must stay
//! anti-aliased and sharp at any angle, size and zoom, on the GPU and the CPU rasterizer alike.

use crate::brush::{BrushTextureKind, CspSensorConfig, GpuBrushDab, NativeBrushConfig};
use crate::compositor::CompositorDisplayConfig;
use crate::cpu::stroke::{CpuStroke, CpuStrokeTarget, CpuTipStore};
use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta};
use crate::gpu::GpuRenderer;
use crate::natural_paint::RibbonMeshBuilder;
use crate::stroke::StrokePoint;
use crate::tiles::{RectI32, TileCoord, TILE_SIZE};
use crate::types::{CameraState, CursorConfig, SurfaceTarget, ViewportRect};
use std::collections::HashMap;

const DOC: u32 = 256;

fn renderer(size: u32) -> Option<GpuRenderer> {
    let r = GpuRenderer::new(SurfaceTarget::Headless { width: size, height: size }, DOC, DOC);
    if r.is_err() {
        eprintln!("Skipping visual quality test (no GPU adapter)");
    }
    r.ok()
}

fn raster_doc(id: &str) -> (Document, String) {
    let dims = CanvasDimensions { width: DOC, height: DOC, dpi: 300 };
    let mut doc =
        Document::new_blank(id, id, dims, CanvasColorMode::Color, "transparent", 60.0, 50);
    doc.layers.clear();
    let lid = "layer".to_string();
    doc.add_layer(LayerNodeMeta::new_raster(&lid, "Layer"), None, false, false);
    doc.active_layer_id = Some(lid.clone());
    (doc, lid)
}

fn mask_tip(w: u32, h: u32, alpha: impl Fn(u32, u32) -> u8) -> Vec<u8> {
    (0..h)
        .flat_map(|y| (0..w).map(move |x| (x, y)))
        .flat_map(|(x, y)| [255, 255, 255, alpha(x, y)])
        .collect()
}

fn tip_brush(tip: &str, anti_alias: u8, compute_path: bool) -> NativeBrushConfig {
    NativeBrushConfig {
        size: 40.0,
        fg_color: [0.0, 0.0, 0.0],
        hardness: 1.0,
        flow: 1.0,
        tip_key: Some(tip.to_string()),
        anti_alias,
        // A per-dab opacity ceiling routes the stroke through the compute rasterizer.
        opacity_sensor: compute_path.then(|| CspSensorConfig {
            use_pressure: true,
            pressure_min: 0.9,
            ..Default::default()
        }),
        ..Default::default()
    }
}

fn tip_dab(center: [f32; 2], half: [f32; 2], angle_deg: f32) -> GpuBrushDab {
    let (s, c) = angle_deg.to_radians().sin_cos();
    GpuBrushDab {
        pos_size: [center[0], center[1], half[0], half[1]],
        rot_tip: [c, s, 0.0, 1.0],
        color_rgba: [0.0, 0.0, 0.0, 1.0],
        bg_grain: [1.0, 1.0, 1.0, 0.0],
        extra: [1.0, 1.0, 1.0, 0.0],
    }
}

/// Alpha of the committed stroke, `DOC × DOC`.
fn commit_alpha(r: &mut GpuRenderer) -> Vec<u8> {
    let (mut doc, lid) = raster_doc("visual-stroke");
    let batch = r
        .commit_gpu_stroke_to_layer(&doc.id, &lid, &doc.layer(&lid).unwrap().grid, None, false, false)
        .expect("commit");
    let grid = &mut doc.layer_mut(&lid).unwrap().grid;
    let _ = grid.apply_gpu_committed_tiles(&lid, batch.tiles, &HashMap::new(), 128);
    r.clear_live_stroke();
    (0..DOC as i32)
        .flat_map(|y| (0..DOC as i32).map(move |x| (x, y)))
        .map(|(x, y)| grid.get_pixel_rgba8(x, y, None)[3])
        .collect()
}

fn gpu_dab_alpha(r: &mut GpuRenderer, brush: &NativeBrushConfig, dab: GpuBrushDab) -> Vec<u8> {
    r.begin_gpu_stroke(DOC, DOC, false, brush.clone(), [0.0, 0.0]);
    let _ = r.stamp_gpu_stroke_dabs(&[dab], &[]);
    commit_alpha(r)
}

fn cpu_dab_alpha(tips: &mut CpuTipStore, brush: &NativeBrushConfig, dab: GpuBrushDab) -> Vec<u8> {
    let set = tips.resolve(brush);
    assert!(set.is_some(), "CPU tip must resolve");
    let mut s =
        CpuStroke::new(brush, set, CpuStrokeTarget::Raster, false, false, None, 0, DOC, DOC);
    s.stamp(&[dab]);
    s.set_base_tile(TileCoord::new(0, 0), None, None);
    let tiles = s.take_live_tiles();
    assert_eq!(tiles.len(), 1);
    assert_eq!(TILE_SIZE as u32, DOC);
    tiles[0].1.as_chunks::<4>().0.iter().map(|p| p[3]).collect()
}

fn ink(alpha: &[u8]) -> f64 {
    alpha.iter().map(|&a| f64::from(a) / 255.0).sum()
}

/// Every rasterizer × one dab, labelled.
fn all_rasterizers(
    r: &mut GpuRenderer,
    tips: &mut CpuTipStore,
    tip: &str,
    aa: u8,
    dab: GpuBrushDab,
) -> [(&'static str, Vec<u8>); 3] {
    [
        ("instanced", gpu_dab_alpha(r, &tip_brush(tip, aa, false), dab)),
        ("compute", gpu_dab_alpha(r, &tip_brush(tip, aa, true), dab)),
        ("cpu", cpu_dab_alpha(tips, &tip_brush(tip, aa, false), dab)),
    ]
}

fn upload_tip(r: &mut GpuRenderer, tips: &mut CpuTipStore, key: &str, w: u32, h: u32, px: Vec<u8>) {
    let kind = BrushTextureKind::Tip;
    r.upload_brush_texture(key.into(), kind, false, w, h, px.clone())
        .expect("GPU tip upload");
    tips.upload(key.into(), kind, false, w, h, px)
        .expect("CPU tip upload");
}

/// A tip inked right up to its texture border must get a smooth outline at any angle, with the
/// exact area of the dab, while anti-aliasing "none" stays strictly 1-bit.
#[test]
fn test_full_bleed_tip_outline_is_antialiased_and_area_exact() {
    let _guard = crate::lock_dx12_test();
    let Some(mut r) = renderer(64) else { return };
    let mut tips = CpuTipStore::new();
    upload_tip(&mut r, &mut tips, "solid", 64, 64, mask_tip(64, 64, |_, _| 255));

    for (half, angle) in [([30.0, 14.0], 17.0), ([21.3, 21.3], 45.0), ([40.0, 3.0], 5.0)] {
        let dab = tip_dab([128.37, 127.81], half, angle);
        let area = f64::from(4.0 * half[0] * half[1]);
        let perimeter = f64::from(4.0 * (half[0] + half[1]));
        let smooth = all_rasterizers(&mut r, &mut tips, "solid", 2, dab);
        for (label, a) in &smooth {
            let total = ink(a);
            assert!(
                (total - area).abs() < area * 0.01 + 0.5,
                "{label} {half:?}@{angle}: ink {total:.1} instead of {area:.1}"
            );
            let partial = a.iter().filter(|&&v| (8..248).contains(&v)).count() as f64;
            assert!(
                partial > perimeter * 0.6,
                "{label} {half:?}@{angle}: only {partial} soft pixels on a {perimeter:.0} px outline"
            );
        }
        for (label, a) in &smooth[1..] {
            let worst = a.iter().zip(&smooth[0].1).map(|(&p, &q)| p.abs_diff(q)).max();
            assert!(worst <= Some(3), "{label} differs from instanced by {worst:?} levels");
        }
        for (label, a) in all_rasterizers(&mut r, &mut tips, "solid", 0, dab) {
            assert!(a.iter().all(|&v| v == 0 || v == 255), "{label}: AA none must stay 1-bit");
        }
    }
}

/// Bristle marks across the long side of a flattened tip must survive the flattening.
#[test]
fn test_flattened_tip_keeps_detail_along_its_long_side() {
    let _guard = crate::lock_dx12_test();
    let Some(mut r) = renderer(64) else { return };
    let mut tips = CpuTipStore::new();
    let stripes = mask_tip(256, 256, |x, _| if (x / 16) % 2 == 0 { 255 } else { 0 });
    upload_tip(&mut r, &mut tips, "stripes", 256, 256, stripes);

    // 2 tip texels per pixel along the dab, 32 across it: stripes are 8 px wide on the canvas.
    let dab = tip_dab([128.0, 128.0], [64.0, 4.0], 0.0);
    for (label, a) in all_rasterizers(&mut r, &mut tips, "stripes", 2, dab) {
        let row = |x: usize| a[128 * DOC as usize + x];
        for stripe in 1..15 {
            let v = row(64 + stripe * 8 + 4);
            let ok = if stripe % 2 == 0 { v > 230 } else { v < 25 };
            assert!(ok, "{label}: stripe {stripe} is blurred to alpha {v}");
        }
    }
}

fn ribbon_points(from: (f64, f64), to: (f64, f64), width: f64) -> Vec<StrokePoint> {
    (0..=40)
        .map(|i| {
            let t = f64::from(i) / 40.0;
            StrokePoint {
                x: from.0 + (to.0 - from.0) * t,
                y: from.1 + (to.1 - from.1) * t,
                pressure: 1.0,
                width: width as _,
                timestamp_ms: f64::from(i) * 4.0,
                ..Default::default()
            }
        })
        .collect()
}

/// The long edges of a ribbon must be smooth and lay down even ink, including ribbons thinner
/// than a pixel, for both orientations of the tip in the ribbon.
#[test]
fn test_ribbon_long_edges_are_antialiased_and_even() {
    let _guard = crate::lock_dx12_test();
    let Some(mut r) = renderer(64) else { return };
    let px = mask_tip(64, 64, |_, _| 255);
    r.upload_brush_texture("rib".into(), BrushTextureKind::Tip, false, 64, 64, px)
        .expect("ribbon tip");
    let (from, to) = ((20.0f64, 100.3f64), (236.0f64, 131.9f64));
    let slope = ((to.1 - from.1) / (to.0 - from.0)).atan();

    for (size, tip_angle) in [(12.0f32, 0.0), (12.0, 90.0), (2.5, 0.0), (0.8, 90.0)] {
        let mut draw = |anti_alias: u8| {
            let brush = NativeBrushConfig {
                size,
                is_ribbon: true,
                custom_tip_angle: tip_angle,
                ..tip_brush("rib", anti_alias, false)
            };
            let (tw, th, subs) = r.resolve_ribbon_tip_dims(&brush);
            let mut mesh = RibbonMeshBuilder::new(tw, th, subs, 7);
            let mut verts = Vec::new();
            let points = ribbon_points(from, to, f64::from(size));
            mesh.push_points(&points, &brush, &mut verts);
            mesh.finish(&brush, &mut verts);
            r.begin_gpu_stroke(DOC, DOC, false, brush, [0.0, 0.0]);
            let _ = r.stamp_gpu_ribbon_vertices(&verts, &[], false);
            commit_alpha(&mut r)
        };
        let a = draw(2);
        let expected = f64::from(size) / slope.cos();
        for x in 40..216usize {
            let column: f64 = (0..DOC as usize)
                .map(|y| f64::from(a[y * DOC as usize + x]) / 255.0)
                .sum();
            assert!(
                (column - expected).abs() < 0.06 + expected * 0.03,
                "size {size} tip {tip_angle}°: column {x} has {column:.3} px of ink, not {expected:.3}"
            );
        }
        if size > 1.0 {
            assert!(
                draw(0).iter().all(|&v| v == 0 || v == 255),
                "size {size}: AA none must stay 1-bit"
            );
        }
    }
}

/// Sharp corners must be closed on their outer side, and both ends of a slanted ribbon must be cut
/// smoothly instead of in stair steps.
#[test]
fn test_ribbon_corners_are_closed_and_ends_are_soft() {
    let _guard = crate::lock_dx12_test();
    let Some(mut r) = renderer(64) else { return };
    let px = mask_tip(64, 64, |_, _| 255);
    r.upload_brush_texture("rib".into(), BrushTextureKind::Tip, false, 64, 64, px)
        .expect("ribbon tip");
    let size = 20.0f32;
    // Left and right turns of 40° to 130°.
    let path = [(30.0, 60.0), (100.0, 40.0), (120.0, 120.0), (60.0, 150.0), (150.0, 200.0), (215.0, 90.0)];
    let mut points = Vec::new();
    for leg in path.windows(2) {
        points.extend(ribbon_points(leg[0], leg[1], f64::from(size)));
    }

    for tip_angle in [0.0, 90.0] {
        for anti_alias in [2u8, 0] {
            let brush = NativeBrushConfig {
                size,
                is_ribbon: true,
                custom_tip_angle: tip_angle,
                ..tip_brush("rib", anti_alias, false)
            };
            let (tw, th, subs) = r.resolve_ribbon_tip_dims(&brush);
            let mut mesh = RibbonMeshBuilder::new(tw, th, subs, 7);
            let mut verts = Vec::new();
            mesh.push_points(&points, &brush, &mut verts);
            mesh.finish(&brush, &mut verts);
            r.begin_gpu_stroke(DOC, DOC, false, brush, [0.0, 0.0]);
            let _ = r.stamp_gpu_ribbon_vertices(&verts, &[], false);
            let a = commit_alpha(&mut r);
            let at = |x: i32, y: i32| a[(y * DOC as i32 + x) as usize];
            let around = |(cx, cy): (f64, f64), radius: f64| {
                let reach = radius.ceil() as i32;
                let (ix, iy) = (cx as i32, cy as i32);
                (iy - reach..=iy + reach)
                    .flat_map(move |y| (ix - reach..=ix + reach).map(move |x| (x, y)))
                    .filter(move |&(x, y)| {
                        (f64::from(x) + 0.5 - cx).hypot(f64::from(y) + 0.5 - cy) <= radius
                    })
            };
            for &corner in &path[1..path.len() - 1] {
                let holes = around(corner, f64::from(size) / 2.0 - 1.0)
                    .filter(|&(x, y)| at(x, y) < 250)
                    .count();
                assert_eq!(holes, 0, "tip {tip_angle}°, AA {anti_alias}: gap at {corner:?}");
            }
            for end in [path[0], path[path.len() - 1]] {
                let soft = around(end, f64::from(size) / 2.0 - 1.5)
                    .filter(|&(x, y)| (8..248).contains(&at(x, y)))
                    .count();
                if anti_alias == 0 {
                    assert_eq!(soft, 0, "AA none must stay 1-bit at {end:?}");
                } else {
                    assert!(soft >= 12, "stair-stepped end at {end:?}: {soft} soft pixels");
                }
            }
        }
    }
}

/// Between 50% and 100% zoom a detailed layer mask must look exactly like the same detail painted
/// into the layer itself.
#[test]
fn test_layer_mask_minifies_like_layer_pixels() {
    let _guard = crate::lock_dx12_test();
    const VIEW: u32 = 192;
    let Some(mut r) = renderer(VIEW) else { return };
    let pattern = |x: u32, y: u32| if (x + y / 3).is_multiple_of(3) { 255u8 } else { 0 };
    let rect = RectI32::new(0, 0, DOC, DOC);
    let coords = || (0..DOC).flat_map(|y| (0..DOC).map(move |x| (x, y)));

    let (mut painted, lid) = raster_doc("painted");
    let px: Vec<u8> = coords().flat_map(|(x, y)| [0, 0, 0, pattern(x, y)]).collect();
    let _ = painted.layer_mut(&lid).unwrap().grid.write_rgba8_rect(&px, rect, 128, None);

    let (mut masked, lid) = raster_doc("masked");
    let solid: Vec<u8> = coords().flat_map(|_| [0, 0, 0, 255]).collect();
    let _ = masked.layer_mut(&lid).unwrap().grid.write_rgba8_rect(&solid, rect, 128, None);
    masked.add_layer_mask(&lid, 0, false).unwrap();
    let mask: Vec<u8> = coords().map(|(x, y)| pattern(x, y)).collect();
    masked.layer_mut(&lid).unwrap().grid.write_mask8_rect(&mask, rect, None).unwrap();

    let vp = ViewportRect { x_px: 0, y_px: 0, width_px: VIEW, height_px: VIEW, dpr: 1.0 };
    for (zoom, rotation) in [(0.93, 0.0), (0.71, 0.0), (0.55, 0.0), (0.66, 0.35)] {
        let center = VIEW as f32 / 2.0;
        let cam = CameraState {
            pan_x: center,
            pan_y: center,
            zoom,
            rotation,
            ..Default::default()
        };
        let mut shoot = |doc: &mut Document| {
            r.sync_document(doc, None).expect("sync");
            let _ = r.render_document_frame(
                doc,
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
            r.readback_headless_rgba8().expect("viewport readback").2
        };
        let (a, b) = (shoot(&mut painted), shoot(&mut masked));
        let m = VIEW as usize / 2;
        let mut worst = 0u8;
        for y in m - 50..m + 50 {
            for x in m - 50..m + 50 {
                let i = (y * VIEW as usize + x) * 4;
                worst = worst.max(a[i].abs_diff(b[i]));
            }
        }
        assert!(worst <= 3, "zoom {zoom}, rotation {rotation}: mask is off by {worst} levels");
    }
}

/// A long session of strokes and documents must not keep growing GPU memory.
#[cfg(target_os = "windows")]
#[test]
fn test_gpu_memory_is_flat_across_many_strokes() {
    let _guard = crate::lock_dx12_test();
    let Some(mut r) = renderer(64) else { return };
    let px = mask_tip(64, 64, |_, _| 255);
    r.upload_brush_texture("solid".into(), BrushTextureKind::Tip, false, 64, 64, px)
        .expect("tip");
    let (doc, lid) = raster_doc("visual-memory");
    let mut run = |strokes: u32| {
        for i in 0..strokes {
            let brush = tip_brush("solid", 2, i % 2 == 0);
            let at = 40.0 + (i % 16) as f32 * 11.0;
            r.begin_gpu_stroke(DOC, DOC, false, brush, [0.0, 0.0]);
            let _ = r.stamp_gpu_stroke_dabs(&[tip_dab([at, 128.0], [30.0, 12.0], 20.0)], &[]);
            let grid = &doc.layer(&lid).unwrap().grid;
            let batch = r
                .commit_gpu_stroke_to_layer(&doc.id, &lid, grid, None, false, false)
                .expect("commit");
            assert!(!batch.tiles.is_empty());
            r.clear_live_stroke();
        }
        crate::gpu_texture::process_gpu_memory(r.device())
    };
    let (Some(warm), Some(end)) = (run(20), run(150)) else {
        return;
    };
    println!("GPU memory: {} MiB after 20 strokes, {} MiB after 170", warm >> 20, end >> 20);
    assert!(end <= warm + (16 << 20), "grew by {} MiB", (end - warm) >> 20);
}
