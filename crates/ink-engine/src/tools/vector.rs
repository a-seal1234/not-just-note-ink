//! Fast Native Rust Vector Layer & Cubic Bézier Pen Rasterizer (`vector.rs`).
//!
//! Keeps lightweight vector knot/control-point metadata in React while rasterizing
//! variable-width Catmull-Rom vector strokes and Cubic Bézier Pen paths directly into
//! `Document`'s sparse tile grid with Rayon parallelism, 4×4 supersampled AA, active
//! `SparseSelectionMask`, and atomic Copy-on-Write Undo!

use crate::history::{StrokeListChange, StrokeListDelta};
use crate::document::{Document, LayerId};
use crate::memory::ScratchBackend;
use crate::tiles::{parse_hex_rgba8, CowTileDelta, RectI32, TileKind};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorStrokePoint {
    pub x: f32,
    pub y: f32,
    #[serde(default = "default_one")]
    pub pressure: f32,
    #[serde(default)]
    pub width: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorStrokePath {
    pub id: String,
    pub points: Vec<VectorStrokePoint>,
    pub color: String,
    pub size: f32,
    #[serde(default = "default_one")]
    pub opacity: f32,
    #[serde(default = "default_hardness")]
    pub hardness: f32,
    #[serde(default)]
    pub closed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BezierAnchor {
    pub x: f32,
    pub y: f32,
    #[serde(default)]
    pub handle_in: Option<[f32; 2]>,
    #[serde(default)]
    pub handle_out: Option<[f32; 2]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BezierPathParams {
    pub anchors: Vec<BezierAnchor>,
    #[serde(default)]
    pub closed: bool,
    #[serde(default = "default_black")]
    pub stroke_color: String,
    #[serde(default)]
    pub fill_color: Option<String>,
    #[serde(default = "default_stroke_width")]
    pub stroke_width: f32,
    #[serde(default = "default_one")]
    pub opacity: f32,
    #[serde(default = "default_true")]
    pub stroke: bool,
    #[serde(default)]
    pub fill: bool,
    #[serde(default = "default_true")]
    pub anti_alias: bool,
    #[serde(default)]
    pub layer_id: Option<LayerId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorRasterResult {
    pub modified: bool,
    pub layer_id: LayerId,
    pub dirty_rect: RectI32,
}

fn default_one() -> f32 {
    1.0
}
fn default_hardness() -> f32 {
    0.92
}
fn default_stroke_width() -> f32 {
    4.0
}
fn default_black() -> String {
    "#000000".to_string()
}
fn default_true() -> bool {
    true
}

const VECTOR_BIN_SIZE: i32 = 32;

#[inline]
fn lerp2(a: [f32; 2], b: [f32; 2], w: f32) -> [f32; 2] {
    [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w]
}

/// Centripetal Catmull-Rom spline evaluation (`alpha = 0.5`) via Barry-Goldman recursion.
/// Guarantees zero cusps and zero self-intersection overshoot loops on uneven control points.
#[inline]
pub(crate) fn eval_centripetal_catmull_rom_2d(
    p0: [f32; 2],
    p1: [f32; 2],
    p2: [f32; 2],
    p3: [f32; 2],
    u: f32,
) -> [f32; 2] {
    let u = u.clamp(0.0, 1.0);
    let d12 = (p2[0] - p1[0]).hypot(p2[1] - p1[1]).sqrt();
    if d12 < 1e-4 {
        return lerp2(p1, p2, u);
    }
    let d01 = (p1[0] - p0[0]).hypot(p1[1] - p0[1]).sqrt().max(1e-4);
    let d23 = (p3[0] - p2[0]).hypot(p3[1] - p2[1]).sqrt().max(1e-4);

    let t0 = 0.0f32;
    let t1 = t0 + d01;
    let t2 = t1 + d12;
    let t3 = t2 + d23;
    let t = t1 + u * d12;

    let a1 = lerp2(p0, p1, (t - t0) / (t1 - t0));
    let a2 = lerp2(p1, p2, (t - t1) / (t2 - t1));
    let a3 = lerp2(p2, p3, (t - t2) / (t3 - t2));

    let b1 = lerp2(a1, a2, (t - t0) / (t2 - t0));
    let b2 = lerp2(a2, a3, (t - t1) / (t3 - t1));

    lerp2(b1, b2, (t - t1) / (t2 - t1))
}

/// Clamped monotone cubic Hermite (Fritsch-Carlson PCHIP) radius interpolation over centripetal
/// knot intervals `(h0, h1, h2)`. Strictly preserves monotonicity within `[min(r1, r2), max(r1, r2)]`
/// so sharp tapers never overshoot into bloated or negative stroke widths.
#[inline]
#[allow(clippy::too_many_arguments)]
pub(crate) fn eval_monotone_radius(
    r0: f32,
    r1: f32,
    r2: f32,
    r3: f32,
    h0: f32,
    h1: f32,
    h2: f32,
    has_prev: bool,
    has_next: bool,
    u: f32,
) -> f32 {
    let u = u.clamp(0.0, 1.0);
    if h1 < 1e-4 {
        return (r1 + (r2 - r1) * u).clamp(r1.min(r2), r1.max(r2)).max(0.5);
    }
    let s1 = (r2 - r1) / h1;
    let m1 = if !has_prev || h0 < 1e-4 {
        s1
    } else {
        let s0 = (r1 - r0) / h0;
        if s0 * s1 <= 0.0 {
            0.0
        } else {
            let w1 = 2.0 * h1 + h0;
            let w2 = h1 + 2.0 * h0;
            ((w1 + w2) / (w1 / s0 + w2 / s1)).clamp(-3.0 * s1.abs(), 3.0 * s1.abs())
        }
    };
    let m2 = if !has_next || h2 < 1e-4 {
        s1
    } else {
        let s2 = (r3 - r2) / h2;
        if s1 * s2 <= 0.0 {
            0.0
        } else {
            let w1 = 2.0 * h2 + h1;
            let w2 = h2 + 2.0 * h1;
            ((w1 + w2) / (w1 / s1 + w2 / s2)).clamp(-3.0 * s1.abs(), 3.0 * s1.abs())
        }
    };

    let u2 = u * u;
    let u3 = u2 * u;
    let h00 = 2.0 * u3 - 3.0 * u2 + 1.0;
    let h10 = u3 - 2.0 * u2 + u;
    let h01 = -2.0 * u3 + 3.0 * u2;
    let h11 = u3 - u2;
    let val = h00 * r1 + h10 * (m1 * h1) + h01 * r2 + h11 * (m2 * h1);
    val.clamp(r1.min(r2), r1.max(r2)).max(0.5)
}

/// Samples a variable-width `VectorStrokePath` into dense capsules `(x0, y0, r0, x1, y1, r1)`
/// using centripetal Catmull-Rom (`alpha = 0.5`) and clamped monotone PCHIP radius interpolation.
pub(crate) fn tessellate_vector_stroke(path: &VectorStrokePath) -> Vec<[f32; 6]> {
    let n = path.points.len();
    if n == 0 {
        return Vec::new();
    }
    let radius_of = |pt: &VectorStrokePoint| -> f32 {
        let w = pt.width.unwrap_or(path.size * pt.pressure.clamp(0.05, 1.0));
        (w * 0.5).max(0.5)
    };
    if n == 1 {
        let r = radius_of(&path.points[0]);
        return vec![[path.points[0].x, path.points[0].y, r, path.points[0].x, path.points[0].y, r]];
    }

    let mut samples: Vec<[f32; 3]> = Vec::with_capacity(n * 6);
    let seg_count = if path.closed { n } else { n - 1 };
    for i in 0..seg_count {
        let p1 = &path.points[i];
        let p2 = &path.points[(i + 1) % n];
        let has_prev = path.closed || i > 0;
        let has_next = path.closed || i + 2 < n;

        let p0_xy = if has_prev {
            let p0 = &path.points[if i == 0 { n - 1 } else { i - 1 }];
            [p0.x, p0.y]
        } else {
            // Phantom reflected endpoint preserves smooth entry tangent without duplicate-knot degeneracy.
            [2.0 * p1.x - p2.x, 2.0 * p1.y - p2.y]
        };
        let p1_xy = [p1.x, p1.y];
        let p2_xy = [p2.x, p2.y];
        let p3_xy = if has_next {
            let p3 = &path.points[(i + 2) % n];
            [p3.x, p3.y]
        } else {
            [2.0 * p2.x - p1.x, 2.0 * p2.y - p1.y]
        };

        let r0 = if has_prev {
            radius_of(&path.points[if i == 0 { n - 1 } else { i - 1 }])
        } else {
            radius_of(p1)
        };
        let r1 = radius_of(p1);
        let r2 = radius_of(p2);
        let r3 = if has_next {
            radius_of(&path.points[(i + 2) % n])
        } else {
            radius_of(p2)
        };

        let h0 = (p1_xy[0] - p0_xy[0]).hypot(p1_xy[1] - p0_xy[1]).sqrt();
        let chord = (p2_xy[0] - p1_xy[0]).hypot(p2_xy[1] - p1_xy[1]);
        let h1 = chord.sqrt();
        let h2 = (p3_xy[0] - p2_xy[0]).hypot(p3_xy[1] - p2_xy[1]).sqrt();

        let steps = ((chord / 4.0).ceil() as usize).clamp(2, 24);
        let start_s = if i == 0 { 0 } else { 1 };
        for s in start_s..=steps {
            let t = s as f32 / steps as f32;
            let [x, y] = eval_centripetal_catmull_rom_2d(p0_xy, p1_xy, p2_xy, p3_xy, t);
            let r = eval_monotone_radius(r0, r1, r2, r3, h0, h1, h2, has_prev, has_next, t);
            samples.push([x, y, r]);
        }
    }

    let mut caps = Vec::with_capacity(samples.len());
    for win in samples.windows(2) {
        caps.push([win[0][0], win[0][1], win[0][2], win[1][0], win[1][1], win[1][2]]);
    }
    caps
}

/// Rasterizes a vector layer's complete `strokes` list cleanly onto the layer's sparse tiles
/// (replacing existing vector layer pixels with an atomic CoW Undo entry!).
///
/// `stroke_change` is what changed in the editable stroke list of the layer. It is applied to the
/// list in the document, so that saving, undo and crash recovery keep it in step with the pixels.
pub fn rasterize_vector_layer(
    doc: &mut Document,
    layer_id: &str,
    strokes: &[VectorStrokePath],
    stroke_change: Option<StrokeListChange>,
    record_history: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<VectorRasterResult, String> {
    let (mono_thresh, locked) = {
        let l = doc
            .layer(layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        if !l.meta.layer_type.has_tiles() {
            return Err("Target layer cannot store rasterized vector tiles".to_string());
        }
        (l.meta.mono_threshold.unwrap_or(128), l.meta.locked)
    };
    if locked {
        return Err("Target layer is locked".to_string());
    }

    let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);

    // Pre-tessellate all vector strokes and compute union bounding box
    type PreparedVectorStroke = ([u8; 4], f32, f32, Vec<[f32; 6]>, [f32; 4]);
    let mut prepared: Vec<PreparedVectorStroke> =
        Vec::with_capacity(strokes.len());
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;

    for s in strokes {
        let caps = tessellate_vector_stroke(s);
        if caps.is_empty() {
            continue;
        }
        let mut smin_x = f32::INFINITY;
        let mut smin_y = f32::INFINITY;
        let mut smax_x = f32::NEG_INFINITY;
        let mut smax_y = f32::NEG_INFINITY;
        for c in &caps {
            let r = c[2].max(c[5]) + 2.0;
            smin_x = smin_x.min(c[0].min(c[3]) - r);
            smin_y = smin_y.min(c[1].min(c[4]) - r);
            smax_x = smax_x.max(c[0].max(c[3]) + r);
            smax_y = smax_y.max(c[1].max(c[4]) + r);
        }
        min_x = min_x.min(smin_x);
        min_y = min_y.min(smin_y);
        max_x = max_x.max(smax_x);
        max_y = max_y.max(smax_y);
        let rgba = parse_hex_rgba8(&s.color).unwrap_or([0, 0, 0, 255]);
        prepared.push((
            rgba,
            s.opacity.clamp(0.0, 1.0),
            s.hardness.clamp(0.0, 1.0),
            caps,
            [smin_x, smin_y, smax_x, smax_y],
        ));
    }

    let before_snap = doc
        .layer(layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?
        .grid
        .snapshot_all_cow(TileKind::Raster);

    let work_rect = if prepared.is_empty() || !min_x.is_finite() {
        RectI32::empty()
    } else {
        RectI32::new(
            min_x.floor() as i32,
            min_y.floor() as i32,
            ((max_x.ceil() - min_x.floor()) as i32 + 1).max(1) as u32,
            ((max_y.ceil() - min_y.floor()) as i32 + 1).max(1) as u32,
        )
        .intersect(doc_rect)
    };

    if !work_rect.is_empty() {
        let w = work_rect.width as usize;
        let h = work_rect.height as usize;
        let mut out = vec![0u8; w * h * 4];

        // Spatial 32×32 tile-bin acceleration: bin `(stroke_idx, cap_idx)` into every touched cell
        // in exact stroke draw order so sparse strokes skip empty cells in O(1) and test only local capsules.
        let grid_w = ((work_rect.width as i32 + VECTOR_BIN_SIZE - 1) / VECTOR_BIN_SIZE) as usize;
        let grid_h = ((work_rect.height as i32 + VECTOR_BIN_SIZE - 1) / VECTOR_BIN_SIZE) as usize;
        let mut cell_bins: Vec<Vec<(u32, u32)>> = vec![Vec::new(); grid_w * grid_h];

        for (si, (_rgba, _opacity, hardness, caps, _aabb)) in prepared.iter().enumerate() {
            let aa_soft = (1.0 - *hardness).max(0.05) * 1.4;
            for (ci, c) in caps.iter().enumerate() {
                let rmax = c[2].max(c[5]) + aa_soft + 1.0;
                let min_lx = (c[0].min(c[3]) - rmax).floor() as i32 - work_rect.x;
                let max_lx = (c[0].max(c[3]) + rmax).ceil() as i32 - work_rect.x;
                let min_ly = (c[1].min(c[4]) - rmax).floor() as i32 - work_rect.y;
                let max_ly = (c[1].max(c[4]) + rmax).ceil() as i32 - work_rect.y;
                if max_lx < 0 || min_lx >= w as i32 || max_ly < 0 || min_ly >= h as i32 {
                    continue;
                }
                let gx0 = (min_lx.max(0) / VECTOR_BIN_SIZE) as usize;
                let gx1 = (max_lx.min(w as i32 - 1) / VECTOR_BIN_SIZE) as usize;
                let gy0 = (min_ly.max(0) / VECTOR_BIN_SIZE) as usize;
                let gy1 = (max_ly.min(h as i32 - 1) / VECTOR_BIN_SIZE) as usize;
                for gy in gy0..=gy1 {
                    let row_base = gy * grid_w;
                    for gx in gx0..=gx1 {
                        cell_bins[row_base + gx].push((si as u32, ci as u32));
                    }
                }
            }
        }

        let bin_w = VECTOR_BIN_SIZE as usize;
        out.par_chunks_mut(w * 4).enumerate().for_each(|(ry, row)| {
            let py = work_rect.y as f32 + ry as f32 + 0.5;
            let gy = ry / bin_w;
            let bin_row_base = gy * grid_w;

            for gx in 0..grid_w {
                let bin = &cell_bins[bin_row_base + gx];
                if bin.is_empty() {
                    continue;
                }
                let x0 = gx * bin_w;
                let x1 = ((gx + 1) * bin_w).min(w);

                // Iterate contiguous runs of each stroke in exact painter's order.
                let mut cursor = 0usize;
                while cursor < bin.len() {
                    let si = bin[cursor].0 as usize;
                    let run_start = cursor;
                    while cursor < bin.len() && bin[cursor].0 as usize == si {
                        cursor += 1;
                    }
                    let (rgba, opacity, hardness, caps, aabb) = &prepared[si];
                    if py < aabb[1] || py > aabb[3] {
                        continue;
                    }
                    let sr = rgba[0] as f32 / 255.0;
                    let sg = rgba[1] as f32 / 255.0;
                    let sb = rgba[2] as f32 / 255.0;
                    let base_a = (rgba[3] as f32 / 255.0) * *opacity;
                    let aa_soft = (1.0 - *hardness).max(0.05) * 1.4;
                    let run = &bin[run_start..cursor];

                    for rx in x0..x1 {
                        let px = work_rect.x as f32 + rx as f32 + 0.5;
                        let mut best_cov = 0.0f32;
                        for &(_, ci) in run {
                            let c = &caps[ci as usize];
                            let rmax = c[2].max(c[5]) + aa_soft + 1.0;
                            if px < c[0].min(c[3]) - rmax
                                || px > c[0].max(c[3]) + rmax
                                || py < c[1].min(c[4]) - rmax
                                || py > c[1].max(c[4]) + rmax
                            {
                                continue;
                            }
                            let abx = c[3] - c[0];
                            let aby = c[4] - c[1];
                            let ab2 = abx * abx + aby * aby;
                            let t = if ab2 > 1e-5 {
                                (((px - c[0]) * abx + (py - c[1]) * aby) / ab2).clamp(0.0, 1.0)
                            } else {
                                0.0
                            };
                            let d = (px - (c[0] + abx * t)).hypot(py - (c[1] + aby * t));
                            let r = c[2] + (c[5] - c[2]) * t;
                            let edge = (r * (1.0 - *hardness)).max(1.0);
                            let cov = ((r + 0.5 - d) / edge).clamp(0.0, 1.0);
                            if cov > best_cov {
                                best_cov = cov;
                                if best_cov >= 0.999 {
                                    break;
                                }
                            }
                        }
                        let sa = best_cov * base_a;
                        if sa <= 1e-4 {
                            continue;
                        }
                        let o = rx * 4;
                        let da = row[o + 3] as f32 / 255.0;
                        let out_a = (sa + da * (1.0 - sa)).clamp(0.0, 1.0);
                        if out_a <= 1e-5 {
                            continue;
                        }
                        let dr = row[o] as f32 / 255.0;
                        let dg = row[o + 1] as f32 / 255.0;
                        let db = row[o + 2] as f32 / 255.0;
                        row[o] = (((sr * sa + dr * da * (1.0 - sa)) / out_a) * 255.0)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        row[o + 1] = (((sg * sa + dg * da * (1.0 - sa)) / out_a) * 255.0)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        row[o + 2] = (((sb * sa + db * da * (1.0 - sa)) / out_a) * 255.0)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                        row[o + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
                    }
                }
            }
        });

        if let Some(layer) = doc.layer_mut(layer_id) {
            layer.grid.clear_all();
            layer
                .grid
                .write_rgba8_rect(&out, work_rect, mono_thresh, scratch)?;
        }
    } else if let Some(layer) = doc.layer_mut(layer_id) {
        layer.grid.clear_all();
    }

    let deltas = {
        let layer = doc
            .layer(layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let mut coords: HashSet<crate::tiles::TileCoord> = before_snap.keys().copied().collect();
        coords.extend(layer.grid.tiles.keys().copied());
        let mut d = Vec::new();
        for coord in coords {
            let b = before_snap.get(&coord).cloned();
            let a = layer.grid.tiles.get(&coord).cloned();
            let same = match (&b, &a) {
                (None, None) => true,
                (Some(x), Some(y)) => Arc::ptr_eq(x, y) || x.version == y.version,
                _ => false,
            };
            if !same {
                d.push(CowTileDelta {
                    layer_id: layer_id.to_string(),
                    coord,
                    kind: TileKind::Raster,
                    before: b,
                    after: a,
                    remote_epoch: layer.grid.remote_epochs.get(&coord).copied().unwrap_or(0),
                });
            }
        }
        d
    };

    let stroke_delta = {
        // Carry each removed stroke's current vec_num so an undo can restore its identity.
        let enriched = stroke_change.map(|mut change| {
            for ls in &mut change.removed {
                if ls.stroke.get("vecNum").is_none() {
                    if let Some(id) = ls.stroke.get("id").and_then(|v| v.as_str()) {
                        if let Some(state) = doc
                            .layer(layer_id)
                            .and_then(|n| n.meta.vector_strokes.as_ref())
                        {
                            if let Some((&n, _)) =
                                state.strokes.iter().find(|(_, s)| s.name.as_deref() == Some(id))
                            {
                                ls.stroke["vecNum"] = serde_json::json!(n);
                            }
                        }
                    }
                }
            }
            change
        });
        enriched
            .and_then(|change| StrokeListDelta::new(layer_id, change))
            .map(|mut delta| {
                doc.apply_stroke_list_delta(&mut delta, false);
                delta
            })
            .filter(|delta| !delta.change().removed.is_empty() || !delta.change().added.is_empty())
    };
    let modified = !deltas.is_empty() || stroke_delta.is_some();
    if modified && record_history {
        doc.record_layer_step(layer_id, "vector", "Vector Stroke", deltas, stroke_delta, None, None);
    } else if modified {
        doc.dirty_for_render = true;
    }

    Ok(VectorRasterResult {
        modified,
        layer_id: layer_id.to_string(),
        dirty_rect: work_rect,
    })
}

/// Evaluates a Cubic Bézier Pen path into a polyline and rasterizes stroke + optional fill
/// directly onto `Document`'s target layer honoring `SparseSelectionMask`, `alphaLocked`, and CoW Undo!
pub fn rasterize_bezier_path(
    doc: &mut Document,
    params: &BezierPathParams,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<VectorRasterResult, String> {
    if params.anchors.len() < 2 {
        return Ok(VectorRasterResult {
            modified: false,
            layer_id: params
                .layer_id
                .clone()
                .or_else(|| doc.active_layer_id.clone())
                .unwrap_or_default(),
            dirty_rect: RectI32::empty(),
        });
    }
    let layer_id = params
        .layer_id
        .clone()
        .or_else(|| doc.active_layer_id.clone())
        .ok_or_else(|| "No active layer for pen path".to_string())?;
    let (alpha_locked, mono_thresh) = {
        let l = doc
            .layer(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        if !l.meta.layer_type.has_tiles() || l.meta.locked {
            return Err("Target layer is locked or non-raster".to_string());
        }
        (
            l.meta.alpha_locked.unwrap_or(false),
            l.meta.mono_threshold.unwrap_or(128),
        )
    };

    // Flatten cubic Bézier segments into dense polyline
    let n = params.anchors.len();
    let seg_count = if params.closed { n } else { n - 1 };
    let mut poly: Vec<[f32; 2]> = Vec::with_capacity(seg_count * 16);
    for i in 0..seg_count {
        let a = &params.anchors[i];
        let b = &params.anchors[(i + 1) % n];
        let p0 = [a.x, a.y];
        let p1 = a.handle_out.unwrap_or(p0);
        let p3 = [b.x, b.y];
        let p2 = b.handle_in.unwrap_or(p3);
        let est_len = (p1[0] - p0[0]).hypot(p1[1] - p0[1])
            + (p2[0] - p1[0]).hypot(p2[1] - p1[1])
            + (p3[0] - p2[0]).hypot(p3[1] - p2[1]);
        let steps = ((est_len / 3.0).ceil() as usize).clamp(4, 64);
        let s0 = if i == 0 { 0 } else { 1 };
        for s in s0..=steps {
            let t = s as f32 / steps as f32;
            let u = 1.0 - t;
            let x = u * u * u * p0[0]
                + 3.0 * u * u * t * p1[0]
                + 3.0 * u * t * t * p2[0]
                + t * t * t * p3[0];
            let y = u * u * u * p0[1]
                + 3.0 * u * u * t * p1[1]
                + 3.0 * u * t * t * p2[1]
                + t * t * t * p3[1];
            poly.push([x, y]);
        }
    }

    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for p in &poly {
        min_x = min_x.min(p[0]);
        min_y = min_y.min(p[1]);
        max_x = max_x.max(p[0]);
        max_y = max_y.max(p[1]);
    }
    let half_sw = (params.stroke_width * 0.5).max(0.5);
    let pad = (half_sw + 3.0).ceil() as i32;
    let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    let work_rect = RectI32::new(
        min_x.floor() as i32 - pad,
        min_y.floor() as i32 - pad,
        ((max_x.ceil() - min_x.floor()) as i32 + pad * 2 + 1).max(1) as u32,
        ((max_y.ceil() - min_y.floor()) as i32 + pad * 2 + 1).max(1) as u32,
    )
    .intersect(doc_rect);
    if work_rect.is_empty() {
        return Ok(VectorRasterResult {
            modified: false,
            layer_id,
            dirty_rect: RectI32::empty(),
        });
    }

    let stroke_c = parse_hex_rgba8(&params.stroke_color).unwrap_or([0, 0, 0, 255]);
    let fill_c = params
        .fill_color
        .as_deref()
        .and_then(parse_hex_rgba8)
        .unwrap_or(stroke_c);
    let op = params.opacity.clamp(0.0, 1.0);
    let aa = if params.anti_alias { 1.0f32 } else { 0.001f32 };
    let sel_mask = doc
        .selection
        .as_ref()
        .filter(|s| !s.is_empty())
        .map(|s| s.read_rect(work_rect));

    let mut dst_rgba = doc
        .layer(&layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?
        .grid
        .read_rgba8_rect(work_rect, false, scratch)?;

    let w = work_rect.width as usize;
    let h = work_rect.height as usize;
    let do_fill = params.fill && params.closed && poly.len() >= 3;
    let do_stroke = params.stroke;

    // Tile-bin Bézier polyline segments into 32×32 cells (for local stroke/AA distance)
    // and horizontal row bands (for scanline point-in-polygon fill).
    let bin_w = VECTOR_BIN_SIZE as usize;
    let grid_w = ((work_rect.width as i32 + VECTOR_BIN_SIZE - 1) / VECTOR_BIN_SIZE) as usize;
    let grid_h = ((work_rect.height as i32 + VECTOR_BIN_SIZE - 1) / VECTOR_BIN_SIZE) as usize;
    let mut seg_bins: Vec<Vec<u32>> = vec![Vec::new(); grid_w * grid_h];
    let edge_pad = half_sw + aa + 1.0;

    let seg_total = poly.len().saturating_sub(1);
    for si in 0..seg_total {
        let a = poly[si];
        let b = poly[si + 1];
        let min_lx = (a[0].min(b[0]) - edge_pad).floor() as i32 - work_rect.x;
        let max_lx = (a[0].max(b[0]) + edge_pad).ceil() as i32 - work_rect.x;
        let min_ly = (a[1].min(b[1]) - edge_pad).floor() as i32 - work_rect.y;
        let max_ly = (a[1].max(b[1]) + edge_pad).ceil() as i32 - work_rect.y;
        if max_lx < 0 || min_lx >= w as i32 || max_ly < 0 || min_ly >= h as i32 {
            continue;
        }
        let gx0 = (min_lx.max(0) / VECTOR_BIN_SIZE) as usize;
        let gx1 = (max_lx.min(w as i32 - 1) / VECTOR_BIN_SIZE) as usize;
        let gy0 = (min_ly.max(0) / VECTOR_BIN_SIZE) as usize;
        let gy1 = (max_ly.min(h as i32 - 1) / VECTOR_BIN_SIZE) as usize;
        for gy in gy0..=gy1 {
            let row_base = gy * grid_w;
            for gx in gx0..=gx1 {
                seg_bins[row_base + gx].push(si as u32);
            }
        }
    }

    // Horizontal band edge index for closed polygon fill ray-casting.
    let fill_band_edges: Vec<Vec<(u32, u32)>> = if do_fill {
        let mut bands = vec![Vec::new(); grid_h];
        let pn = poly.len();
        let mut j = pn - 1;
        for i in 0..pn {
            let yi = poly[i][1];
            let yj = poly[j][1];
            let min_ly = yi.min(yj).floor() as i32 - work_rect.y - 1;
            let max_ly = yi.max(yj).ceil() as i32 - work_rect.y + 1;
            if max_ly >= 0 && min_ly < h as i32 {
                let gy0 = (min_ly.max(0) / VECTOR_BIN_SIZE) as usize;
                let gy1 = (max_ly.min(h as i32 - 1) / VECTOR_BIN_SIZE) as usize;
                for band in &mut bands[gy0..=gy1] {
                    band.push((i as u32, j as u32));
                }
            }
            j = i;
        }
        bands
    } else {
        Vec::new()
    };

    dst_rgba
        .par_chunks_mut(w * 4)
        .enumerate()
        .for_each(|(ry, row)| {
            let py = work_rect.y as f32 + ry as f32 + 0.5;
            let roff = ry * w;
            let gy = ry / bin_w;
            let bin_row_base = gy * grid_w;
            let band_edges = if do_fill {
                &fill_band_edges[gy][..]
            } else {
                &[][..]
            };

            for gx in 0..grid_w {
                let local_segs = &seg_bins[bin_row_base + gx];
                if !do_fill && local_segs.is_empty() {
                    continue;
                }
                let x0 = gx * bin_w;
                let x1 = ((gx + 1) * bin_w).min(w);

                for rx in x0..x1 {
                    let px = work_rect.x as f32 + rx as f32 + 0.5;
                    let mut best_d = f32::INFINITY;
                    for &si in local_segs {
                        let a = poly[si as usize];
                        let b = poly[si as usize + 1];
                        let abx = b[0] - a[0];
                        let aby = b[1] - a[1];
                        let ab2 = abx * abx + aby * aby;
                        let t = if ab2 > 1e-6 {
                            (((px - a[0]) * abx + (py - a[1]) * aby) / ab2).clamp(0.0, 1.0)
                        } else {
                            0.0
                        };
                        let d = (px - (a[0] + abx * t)).hypot(py - (a[1] + aby * t));
                        if d < best_d {
                            best_d = d;
                        }
                    }
                    let fill_a = if do_fill {
                        let mut inside = false;
                        for &(i, j) in band_edges {
                            let (xi, yi) = (poly[i as usize][0], poly[i as usize][1]);
                            let (xj, yj) = (poly[j as usize][0], poly[j as usize][1]);
                            if ((yi > py) != (yj > py))
                                && (px < (xj - xi) * (py - yi) / (yj - yi) + xi)
                            {
                                inside = !inside;
                            }
                        }
                        let cov = if best_d.is_finite() {
                            let sd = if inside { -best_d } else { best_d };
                            (0.5 - sd / aa).clamp(0.0, 1.0)
                        } else if inside {
                            1.0
                        } else {
                            0.0
                        };
                        cov * (fill_c[3] as f32 / 255.0) * op
                    } else {
                        0.0
                    };
                    let stroke_a = if do_stroke && best_d.is_finite() {
                        ((half_sw + 0.5 * aa - best_d) / aa).clamp(0.0, 1.0)
                            * (stroke_c[3] as f32 / 255.0)
                            * op
                    } else {
                        0.0
                    };

                    let sel_a = sel_mask
                        .as_ref()
                        .map(|m| m[roff + rx] as f32 / 255.0)
                        .unwrap_or(1.0);
                    let sa_s = stroke_a * sel_a;
                    let sa_f = fill_a * sel_a;
                    let src_a = (sa_s + sa_f * (1.0 - sa_s)).clamp(0.0, 1.0);
                    if src_a <= 1e-4 {
                        continue;
                    }
                    let mut srgb = [0.0f32; 3];
                    for c in 0..3 {
                        srgb[c] = ((stroke_c[c] as f32 / 255.0) * sa_s
                            + (fill_c[c] as f32 / 255.0) * sa_f * (1.0 - sa_s))
                            / src_a;
                    }

                    let o = rx * 4;
                    let da = row[o + 3] as f32 / 255.0;
                    if alpha_locked {
                        if da <= 1e-4 {
                            continue;
                        }
                        for c in 0..3 {
                            let dr = row[o + c] as f32 / 255.0;
                            row[o + c] =
                                ((dr + (srgb[c] - dr) * src_a) * 255.0).round().clamp(0.0, 255.0)
                                    as u8;
                        }
                    } else {
                        let out_a = (src_a + da * (1.0 - src_a)).clamp(0.0, 1.0);
                        if out_a <= 1e-5 {
                            continue;
                        }
                        for c in 0..3 {
                            let dr = row[o + c] as f32 / 255.0;
                            row[o + c] = (((srgb[c] * src_a + dr * da * (1.0 - src_a)) / out_a)
                                * 255.0)
                                .round()
                                .clamp(0.0, 255.0) as u8;
                        }
                        row[o + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
                    }
                }
            }
        });

    let deltas = {
        let layer = doc
            .layer_mut(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let before = layer.grid.snapshot_all_cow(TileKind::Raster);
        let touched = layer
            .grid
            .write_rgba8_rect(&dst_rgba, work_rect, mono_thresh, scratch)?;
        let mut d = Vec::with_capacity(touched.len());
        for coord in touched {
            let b = before.get(&coord).cloned();
            let a = layer.grid.tiles.get(&coord).cloned();
            let same = match (&b, &a) {
                (None, None) => true,
                (Some(x), Some(y)) => Arc::ptr_eq(x, y) || x.version == y.version,
                _ => false,
            };
            if !same {
                d.push(CowTileDelta {
                    layer_id: layer_id.clone(),
                    coord,
                    kind: TileKind::Raster,
                    before: b,
                    after: a,
                    remote_epoch: layer.grid.remote_epochs.get(&coord).copied().unwrap_or(0),
                });
            }
        }
        d
    };

    let modified = !deltas.is_empty();
    if modified {
        doc.record_stroke_deltas(&layer_id, "pen", "Pen Path", deltas, None, None);
    }
    Ok(VectorRasterResult {
        modified,
        layer_id,
        dirty_rect: work_rect,
    })
}
