//! Easy Fill Brush: the user drags a brush over the drawing and, on release, every area the trail
//! crossed is flat-filled up to its lineart.
//!
//! How it works, on a window around the trail that grows only when a crossed area leaves it:
//! 1. The reference (reference layers, all layers or the active layer) is split into flat colors.
//! 2. Thin dark structures among them are classified as ink. Ink and anti-aliased edges form the
//!    barrier, everything else is paintable, no matter if it is empty or already painted.
//! 3. The barrier is closed by `close_gap`, which splits the paintable pixels into areas.
//! 4. Areas crossed by the trail are selected. Small cells cut out by hatching join them.
//! 5. The fill also goes under hatching and texture lines inside the selected areas, but stops
//!    `area_scale` px into the outline. Ink that the fill would hide is kept.
//!
//! Steps 1 to 3 do not depend on the trail. `EasyFillCache` keeps their result, so the areas can be
//! shown while the brush is down and the release only has to write the pixels.

use crate::document::{BlendMode, Document, LayerNode, LayerNodeMeta, LayerType};
use crate::memory::ScratchBackend;
use crate::tiles::{parse_hex_rgba8, RectI32};
use crate::tools::fill::{
    binary_mask_to_coverage, build_reference_rgba, commit_fill_coverage_mask,
    composite_document_rect_rgba, dilate_1d_horiz, dilate_1d_vert, erode_1d_horiz, erode_1d_vert,
    is_layer_or_ancestor_reference, morph_close_isotropic, premul_diff_linf, premul_rgba8,
    resolve_target_layer_id, CompositeLayerFilter, FillOutcome, FillReferMode,
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::hash::{Hash, Hasher};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EasyFillParams {
    pub points: Vec<[f32; 2]>,
    pub brush_radius: f32,
    pub color: String,
    #[serde(default = "default_tolerance")]
    pub tolerance: u8,
    #[serde(default = "default_close_gap")]
    pub close_gap: u32,
    #[serde(default = "default_area_scale")]
    pub area_scale: i32,
    /// Hatching lines and cells up to this many px wide do not stop the fill (0 = off).
    #[serde(default = "default_detail")]
    pub detail: u32,
    #[serde(default = "default_true")]
    pub anti_alias: bool,
    #[serde(default = "default_one")]
    pub opacity: f32,
    #[serde(default)]
    pub refer_mode: FillReferMode,
    #[serde(default)]
    pub layer_id: Option<String>,
}

fn default_tolerance() -> u8 {
    32
}
fn default_close_gap() -> u32 {
    10
}
fn default_area_scale() -> i32 {
    1
}
fn default_detail() -> u32 {
    8
}
fn default_true() -> bool {
    true
}
fn default_one() -> f32 {
    1.0
}

/// Ink up to this wide counts as a line in any dark color.
const LINE_WIDTH: u32 = 12;
/// Near-black ink counts as a line up to this width, wider parts are solid black areas.
const BLACK_LINE_WIDTH: u32 = 40;
/// How deep (px) lines are explored when measuring their thickness.
const MAX_LINE_DEPTH: u8 = 48;

/// Neighbors of pixel `i`: left, right, up, down.
#[inline]
fn neighbors4(i: usize, w: usize, h: usize) -> impl Iterator<Item = usize> {
    let (x, y) = (i % w, i / w);
    [
        (x > 0).then(|| i - 1),
        (x + 1 < w).then_some(i + 1),
        (y > 0).then(|| i - w),
        (y + 1 < h).then_some(i + w),
    ]
    .into_iter()
    .flatten()
}

/// Brightness over white paper. Transparent counts as slightly brighter than opaque white, so
/// white ink on an empty layer still reads as ink.
#[inline]
fn brightness(p: [u8; 4]) -> i32 {
    let a = i32::from(p[3]);
    let c = (i32::from(p[0]) * 299 + i32::from(p[1]) * 587 + i32::from(p[2]) * 114) / 1000;
    c + 255 - a - a / 8
}

#[inline]
fn diff(a: [u8; 4], b: [u8; 4]) -> i32 {
    premul_diff_linf(a.map(i32::from), b.map(i32::from))
}

#[inline]
fn over_white(p: [u8; 4]) -> [u8; 4] {
    let k = 255 - p[3];
    [
        p[0].saturating_add(k),
        p[1].saturating_add(k),
        p[2].saturating_add(k),
        255,
    ]
}

fn to_premul(rgba: &[u8]) -> Vec<[u8; 4]> {
    rgba.par_chunks_exact(4)
        .map(|p| premul_rgba8(p[0], p[1], p[2], p[3]).map(|v| v.clamp(0, 255) as u8))
        .collect()
}

/// 0/1 mask of a round brush dragged along `points`.
fn rasterize_trail(points: &[[f32; 2]], radius: f32, rect: RectI32) -> Vec<u8> {
    let (w, h) = (rect.width as i32, rect.height as i32);
    let mut out = vec![0u8; (w * h) as usize];
    let r2 = radius * radius;
    let last = points.len() - 1;
    for s in 0..last.max(1) {
        let (a, b) = (points[s], points[(s + 1).min(last)]);
        let (ax, ay) = (a[0] - rect.x as f32, a[1] - rect.y as f32);
        let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
        let len2 = dx * dx + dy * dy;
        let x0 = ((ax + dx.min(0.0) - radius).floor() as i32).max(0);
        let x1 = ((ax + dx.max(0.0) + radius).ceil() as i32).min(w - 1);
        let y0 = ((ay + dy.min(0.0) - radius).floor() as i32).max(0);
        let y1 = ((ay + dy.max(0.0) + radius).ceil() as i32).min(h - 1);
        for y in y0..=y1 {
            for x in x0..=x1 {
                let (px, py) = (x as f32 + 0.5 - ax, y as f32 + 0.5 - ay);
                let t = if len2 > 1e-4 {
                    ((px * dx + py * dy) / len2).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let (ex, ey) = (px - dx * t, py - dy * t);
                if ex * ex + ey * ey <= r2 {
                    out[(y * w + x) as usize] = 1;
                }
            }
        }
    }
    out
}

/// Scanline flood that writes `id` into unlabeled pixels accepted by `open`. Returns the area.
fn flood_label(
    labels: &mut [u32],
    (w, h): (usize, usize),
    seed: usize,
    id: u32,
    stack: &mut Vec<u32>,
    open: impl Fn(usize) -> bool,
) -> u32 {
    let mut area = 0u32;
    stack.clear();
    stack.push(seed as u32);
    while let Some(s) = stack.pop() {
        let s = s as usize;
        if labels[s] != 0 || !open(s) {
            continue;
        }
        let y = s / w;
        let row = y * w;
        let (mut l, mut r) = (s, s);
        while l > row && labels[l - 1] == 0 && open(l - 1) {
            l -= 1;
        }
        while r + 1 < row + w && labels[r + 1] == 0 && open(r + 1) {
            r += 1;
        }
        labels[l..=r].fill(id);
        area += (r - l + 1) as u32;
        for ny in [y.checked_sub(1), (y + 1 < h).then_some(y + 1)]
            .into_iter()
            .flatten()
        {
            let mut in_span = false;
            for i in (ny * w + l - row)..=(ny * w + r - row) {
                let hit = labels[i] == 0 && open(i);
                if hit && !in_span {
                    stack.push(i as u32);
                }
                in_span = hit;
            }
        }
    }
    area
}

/// Chessboard distance of every labeled pixel to the nearest pixel with another label.
/// The window border does not count as an edge.
fn inner_distance(labels: &[u32], w: usize, h: usize) -> Vec<u16> {
    let mut d = vec![u16::MAX; w * h];
    let step = |d: &[u16], i: usize, n: usize| {
        if labels[n] == labels[i] {
            d[n].saturating_add(1)
        } else {
            1
        }
    };
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            if labels[i] == 0 {
                d[i] = 0;
                continue;
            }
            let mut v = u16::MAX;
            if x > 0 {
                v = v.min(step(&d, i, i - 1));
            }
            if y > 0 {
                v = v.min(step(&d, i, i - w));
                if x > 0 {
                    v = v.min(step(&d, i, i - w - 1));
                }
                if x + 1 < w {
                    v = v.min(step(&d, i, i - w + 1));
                }
            }
            d[i] = v;
        }
    }
    for y in (0..h).rev() {
        for x in (0..w).rev() {
            let i = y * w + x;
            if labels[i] == 0 {
                continue;
            }
            let mut v = d[i];
            if x + 1 < w {
                v = v.min(step(&d, i, i + 1));
            }
            if y + 1 < h {
                v = v.min(step(&d, i, i + w));
                if x > 0 {
                    v = v.min(step(&d, i, i + w - 1));
                }
                if x + 1 < w {
                    v = v.min(step(&d, i, i + w + 1));
                }
            }
            d[i] = v;
        }
    }
    d
}

/// Widest square that fits into each label, in px.
fn label_widths(labels: &[u32], dist: &[u16], count: usize) -> Vec<u32> {
    let mut out = vec![0u32; count + 1];
    for (&l, &d) in labels.iter().zip(dist) {
        let v = &mut out[l as usize];
        *v = (*v).max(u32::from(d));
    }
    for v in &mut out {
        *v = (*v * 2).saturating_sub(1);
    }
    out
}

/// Splits the reference into flat colors. Label 0 = anti-aliased edges and other non-flat pixels.
fn segment_flat_colors(pm: &[[u8; 4]], w: usize, h: usize, tol: i32) -> (Vec<u32>, usize) {
    let flat_tol = (tol / 2).max(4);
    // 2 = flat, 1 = the brightest spot of a slit too narrow to have a flat pixel
    let mut seeds = vec![0u8; w * h];
    seeds.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        for (x, cell) in row.iter_mut().enumerate() {
            let c = pm[y * w + x];
            let around = |test: &dyn Fn([u8; 4]) -> bool| {
                (y.saturating_sub(1)..=(y + 1).min(h - 1)).all(|ny| {
                    (x.saturating_sub(1)..=(x + 1).min(w - 1)).all(|nx| test(pm[ny * w + nx]))
                })
            };
            *cell = if around(&|p| diff(p, c) <= flat_tol) {
                2
            } else {
                u8::from(around(&|p| brightness(p) <= brightness(c)))
            };
        }
    });
    let mut labels = vec![0u32; w * h];
    let mut stack = Vec::new();
    let mut count = 0u32;
    for kind in [2, 1] {
        for i in 0..w * h {
            if seeds[i] == kind && labels[i] == 0 {
                count += 1;
                let c = pm[i];
                flood_label(&mut labels, (w, h), i, count, &mut stack, |n| {
                    diff(pm[n], c) <= tol
                });
            }
        }
    }
    (labels, count as usize)
}

/// 0/1 map of the pixels a fill has to stop at: lines and the soft edges around them.
fn build_barrier(
    pm: &[[u8; 4]],
    colors: &[u32],
    count: usize,
    (w, h): (usize, usize),
    tol: i32,
) -> Vec<u8> {
    let dist = inner_distance(colors, w, h);
    let widths = label_widths(colors, &dist, count);
    let mut area = vec![0u64; count + 1];
    let mut sum = vec![0i64; count + 1];
    for (&l, &p) in colors.iter().zip(pm) {
        area[l as usize] += 1;
        sum[l as usize] += i64::from(brightness(p));
    }
    let mean = |l: usize| (sum[l] / (area[l].max(1) as i64)) as i32;
    let (mut lighter, mut darker) = (vec![0u32; count + 1], vec![0u32; count + 1]);
    for i in 0..w * h {
        let l = colors[i] as usize;
        if l == 0 || dist[i] > 1 {
            continue;
        }
        for n in neighbors4(i, w, h) {
            if colors[n] as usize != l {
                let k = brightness(pm[n]) - mean(l);
                lighter[l] += u32::from(k > 4);
                darker[l] += u32::from(k < -4);
            }
        }
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Kind {
        Area,
        Ink,
        SolidBlack,
    }
    let mut kinds = vec![Kind::Area; count + 1];
    kinds[0] = Kind::Ink;
    for l in 1..=count {
        let edge = lighter[l] + darker[l];
        if edge == 0 {
            continue;
        }
        let light = lighter[l] as f32 / edge as f32;
        let width = widths[l];
        let elongated = width < 6 || area[l] >= 6 * u64::from(width) * u64::from(width);
        let key = mean(l);
        if width <= 3 && light > 0.2 {
            // Leftovers of a soft edge
            kinds[l] = Kind::Ink;
        } else if light >= 0.85 && elongated {
            if (width <= LINE_WIDTH && key < 160) || (width <= BLACK_LINE_WIDTH && key < 80) {
                kinds[l] = Kind::Ink;
            } else if key < 80 {
                kinds[l] = Kind::SolidBlack;
            }
        }
    }

    // Solid black joined with the lineart: only its wide part is an area, the lines are not
    let solid_wide = kinds.contains(&Kind::SolidBlack).then(|| {
        let r = (BLACK_LINE_WIDTH / 2) as usize;
        let core: Vec<u8> = colors
            .iter()
            .zip(&dist)
            .map(|(&l, &d)| u8::from(kinds[l as usize] == Kind::SolidBlack && usize::from(d) > r))
            .collect();
        dilate_1d_vert(&dilate_1d_horiz(&core, w, h, r), w, h, r)
    });
    let mut barrier: Vec<u8> = (0..w * h)
        .into_par_iter()
        .map(|i| match kinds[colors[i] as usize] {
            Kind::Area => 0,
            Kind::Ink => 1,
            Kind::SolidBlack => u8::from(solid_wide.as_ref().is_none_or(|m| m[i] == 0)),
        })
        .collect();
    follow_faint_lines(&mut barrier, pm, (w, h), (tol / 3).max(6));
    barrier
}

/// Pen pressure fades lines out until they are within the tolerance of the paper. Where such a
/// faint line goes on from a clear one, it is still a line.
fn follow_faint_lines(barrier: &mut [u8], pm: &[[u8; 4]], (w, h): (usize, usize), contrast: i32) {
    let light: Vec<i32> = pm.par_iter().map(|&p| brightness(p)).collect();
    let is_ridge = |i: usize| {
        let (x, y) = ((i % w) as i32, (i / w) as i32);
        let at = |dx: i32, dy: i32| {
            let (nx, ny) = (x + dx, y + dy);
            let inside = nx >= 0 && ny >= 0 && nx < w as i32 && ny < h as i32;
            inside.then(|| light[ny as usize * w + nx as usize])
        };
        [(1, 0), (0, 1), (1, 1), (1, -1)]
            .into_iter()
            .any(|(dx, dy)| {
                (1..=3).any(|s| match (at(dx * s, dy * s), at(-dx * s, -dy * s)) {
                    (Some(a), Some(b)) => a.min(b) - light[i] >= contrast,
                    _ => false,
                })
            })
    };
    let mut stack: Vec<u32> = (0..w * h)
        .filter(|&i| barrier[i] != 0)
        .map(|i| i as u32)
        .collect();
    while let Some(i) = stack.pop() {
        let (x, y) = (i as usize % w, i as usize / w);
        for ny in y.saturating_sub(1)..=(y + 1).min(h - 1) {
            for nx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                let n = ny * w + nx;
                if barrier[n] == 0 && is_ridge(n) {
                    barrier[n] = 1;
                    stack.push(n as u32);
                }
            }
        }
    }
}

/// Up to this many px a spot may be a pocket between lines.
fn pocket_size(gap: usize) -> u32 {
    ((gap * gap) as u32 * 16).max(256)
}

/// Paintable areas between the lines. `ids` is 0 on barrier pixels.
struct Areas {
    ids: Vec<u32>,
    count: usize,
    width: Vec<u32>,
    size: Vec<u32>,
    /// Touches the canvas border, so this is most likely the background.
    open: Vec<bool>,
    /// Leaves the analyzed window.
    cut: Vec<bool>,
    /// Pinched corner -> the area it is a corner of (0 = none).
    corner_of: Vec<u32>,
    /// A corner that is only a thin band along a line.
    band: Vec<bool>,
    /// Pocket between texture lines -> the areas it is open to.
    pockets: BTreeMap<u32, Vec<u32>>,
}

/// For every id: does it touch the canvas border, and does it leave the window elsewhere.
fn touches_border(
    ids: &[u32],
    count: usize,
    rect: RectI32,
    doc_rect: RectI32,
) -> (Vec<bool>, Vec<bool>) {
    let (w, h) = (rect.width as usize, rect.height as usize);
    let (mut open, mut cut) = (vec![false; count + 1], vec![false; count + 1]);
    let mut mark = |i: usize, at_doc_border: bool| {
        if at_doc_border {
            open[ids[i] as usize] = true;
        } else {
            cut[ids[i] as usize] = true;
        }
    };
    for x in 0..w {
        mark(x, rect.y <= doc_rect.y);
        mark((h - 1) * w + x, rect.bottom() >= doc_rect.bottom());
    }
    for y in 0..h {
        mark(y * w, rect.x <= doc_rect.x);
        mark(y * w + w - 1, rect.right() >= doc_rect.right());
    }
    // Id 0 is the barrier
    (open[0], cut[0]) = (false, false);
    (open, cut)
}

/// (pinched piece, area it opens into) -> width of the opening.
fn find_openings(
    ids: &[u32],
    colors: &[u32],
    cores: u32,
    w: usize,
    h: usize,
) -> BTreeMap<(u32, u32), u32> {
    let mut openings: BTreeMap<(u32, u32), u32> = BTreeMap::new();
    for i in 0..w * h {
        if ids[i] <= cores {
            continue;
        }
        for n in neighbors4(i, w, h) {
            let o = ids[n];
            if o != 0 && o <= cores && colors[n] == colors[i] {
                *openings.entry((ids[i], o)).or_default() += 1;
            }
        }
    }
    openings
}

fn build_areas(
    colors: &[u32],
    barrier: &[u8],
    gap: usize,
    ignore_hatching: bool,
    rect: RectI32,
    doc_rect: RectI32,
) -> Areas {
    let (w, h) = (rect.width as usize, rect.height as usize);
    let closed = morph_close_isotropic(barrier, w, h, gap);
    let mut ids = vec![0u32; w * h];
    let mut size = vec![0u32];
    let mut stack = Vec::new();
    // Areas proper first, then what the gap closing pinched off: narrow strands and corners
    let mut cores = 0u32;
    for pass in 0..2 {
        for i in 0..w * h {
            if ids[i] != 0 || barrier[i] != 0 || (pass == 0 && closed[i] != 0) {
                continue;
            }
            let c = colors[i];
            let id = size.len() as u32;
            let area = flood_label(&mut ids, (w, h), i, id, &mut stack, |n| {
                barrier[n] == 0 && colors[n] == c && (pass == 1 || closed[n] == 0)
            });
            size.push(area);
        }
        if pass == 0 {
            // A few px that happened to stay open are not an area of their own
            let min_core = (gap * gap / 4) as u32;
            let mut kept = vec![0u32];
            let renumber: Vec<u32> = size
                .iter()
                .enumerate()
                .map(|(id, &n)| {
                    if id == 0 || n < min_core {
                        return 0;
                    }
                    kept.push(n);
                    kept.len() as u32 - 1
                })
                .collect();
            if kept.len() < size.len() {
                ids.par_iter_mut()
                    .for_each(|id| *id = renumber[*id as usize]);
                size = kept;
            }
            cores = size.len() as u32 - 1;
        }
    }
    let mut count = size.len() - 1;

    let (mut open, mut cut) = touches_border(&ids, count, rect, doc_rect);

    // Which areas each pinched piece opens into, and how wide the openings are
    let mut openings = find_openings(&ids, colors, cores, w, h);

    // The nearest area for every pixel of the pinched pieces, and the distance to it
    let mut near = vec![0u32; w * h];
    let mut dist = vec![0u32; w * h];
    let mut frontier = Vec::new();
    for i in 0..w * h {
        if ids[i] != 0 && ids[i] <= cores {
            near[i] = ids[i];
            if neighbors4(i, w, h).any(|n| ids[n] > cores) {
                frontier.push(i as u32);
            }
        }
    }
    let mut next = Vec::new();
    while !frontier.is_empty() {
        for &i in &frontier {
            let i = i as usize;
            for n in neighbors4(i, w, h) {
                if ids[n] > cores && near[n] == 0 && colors[n] == colors[i] {
                    near[n] = near[i];
                    dist[n] = dist[i] + 1;
                    next.push(n as u32);
                }
            }
        }
        frontier.clear();
        std::mem::swap(&mut frontier, &mut next);
    }

    // (area, area, piece) -> length and width of the passage, measured where both ends meet
    let mut passages: BTreeMap<(u32, u32, u32), (u32, u32)> = BTreeMap::new();
    if ignore_hatching {
        for i in 0..w * h {
            if ids[i] <= cores {
                continue;
            }
            for n in neighbors4(i, w, h) {
                let (a, b) = (near[i], near[n]);
                if ids[n] == ids[i] && a < b {
                    let (length, width) = passages.entry((a, b, ids[i])).or_insert((u32::MAX, 0));
                    *length = (*length).min(dist[i] + dist[n]);
                    *width += 1;
                }
            }
        }
    }
    // (area, area) -> the widest opening between them
    let mut doors: BTreeMap<(u32, u32), u32> = BTreeMap::new();
    for (&(a, b, _), &(_, width)) in &passages {
        let door = doors.entry((a, b)).or_default();
        *door = (*door).max(width);
    }

    // Two long passages with only a thin line between them, or one wider than any gap, are the
    // space between loose hatching lines and not a gap in an outline: the areas on both ends are
    // one area
    if ignore_hatching {
        passages.retain(|&(a, b, _), &mut (length, _)| {
            length >= (gap as u32 * 3 / 5).max(4) && !open[a as usize] && !open[b as usize]
        });

        let mut joined: BTreeSet<(u32, u32)> = BTreeSet::new();
        let mut widths: BTreeMap<(u32, u32), u32> = BTreeMap::new();
        for (&(a, b, _), &(_, width)) in &passages {
            let total = widths.entry((a, b)).or_default();
            *total += width;
            if *total > gap as u32 * 2 {
                joined.insert((a, b));
            }
        }
        let contacts = if passages.len() > 1 {
            contacts_across_lines(&ids, cores, w, h)
        } else {
            BTreeMap::new()
        };
        for (&(p, q), &(contact, line)) in &contacts {
            for (&(a, b, _), &(length_p, _)) in passages.iter().filter(|(k, _)| k.2 == p) {
                if let Some(&(length_q, _)) = passages.get(&(a, b, q)) {
                    let length = length_p.min(length_q);
                    // Dashes of an outline are longer than the outline is thick
                    if contact * 2 >= length && line <= contact * length / 2 {
                        joined.insert((a, b));
                    }
                }
            }
        }
        let mut same: Vec<u32> = (0..=count as u32).collect();
        for &(a, b) in &joined {
            let (ra, rb) = (same[a as usize], same[b as usize]);
            same.iter_mut().filter(|r| **r == rb).for_each(|r| *r = ra);
        }
        if same.iter().enumerate().any(|(i, &r)| i as u32 != r) {
            ids.par_iter_mut().for_each(|id| *id = same[*id as usize]);
            near.par_iter_mut().for_each(|id| *id = same[*id as usize]);
            doors = doors
                .into_iter()
                .fold(BTreeMap::new(), |mut m, ((a, b), n)| {
                    let (a, b) = (same[a as usize], same[b as usize]);
                    if a != b {
                        let door = m.entry((a.min(b), a.max(b))).or_default();
                        *door = n.max(*door);
                    }
                    m
                });
            for id in 1..=cores as usize {
                let r = same[id] as usize;
                if r != id {
                    size[r] += std::mem::take(&mut size[id]);
                    cut[r] |= cut[id];
                }
            }
            openings = openings
                .into_iter()
                .fold(BTreeMap::new(), |mut m, ((id, o), n)| {
                    *m.entry((id, same[o as usize])).or_default() += n;
                    m
                });
        }
    }

    // A strand about as wide as the gap setting: its widest spots are not areas of their own, and
    // the bands along the lines at its ends belong to the areas there
    let wedge = ((gap + 2) * (gap + 2) * 8) as u32;
    let mut necks = vec![0u32; count + 1];
    openings.iter().for_each(|(k, n)| necks[k.0 as usize] += n);
    let is_strand = |id: u32| {
        let k = id as usize;
        id > cores && size[k] > wedge && necks[k] * (gap as u32) < size[k]
    };
    let mut strand_of = vec![0u32; count + 1];
    if openings.keys().any(|k| is_strand(k.0)) {
        let widths = label_widths(&ids, &inner_distance(&ids, w, h), count);
        let mut best = vec![0u32; count + 1];
        for (&(id, o), &n) in &openings {
            let (k, width) = (o as usize, widths[o as usize]);
            let spot =
                width <= gap as u32 * 2 && n * 4 >= width * 3 && size[k] <= size[id as usize];
            if is_strand(id) && spot && n > best[k] {
                (best[k], strand_of[k]) = (n, id);
            }
        }
        let reach = gap as u32 / 2 + 1;
        let old = std::mem::take(&mut ids);
        ids = (0..w * h)
            .into_par_iter()
            .map(|i| {
                let id = old[i];
                if strand_of[id as usize] != 0 {
                    // Labeled again below
                    return u32::MAX;
                }
                if !is_strand(id) {
                    return id;
                }
                let o = near[i];
                let band = o != 0 && strand_of[o as usize] == 0 && dist[i] <= reach;
                if band {
                    o
                } else {
                    u32::MAX
                }
            })
            .collect();
        near.par_iter_mut().for_each(|o| {
            if strand_of[*o as usize] != 0 {
                *o = 0;
            }
        });
        let relabel: Vec<bool> = ids.iter().map(|&id| id == u32::MAX).collect();
        ids.par_iter_mut()
            .for_each(|id| *id = if *id == u32::MAX { 0 } else { *id });
        for i in 0..w * h {
            if relabel[i] && ids[i] == 0 {
                count += 1;
                flood_label(&mut ids, (w, h), i, count as u32, &mut stack, |n| {
                    relabel[n] && colors[n] == colors[i]
                });
            }
        }
        size = vec![0; count + 1];
        ids.iter().for_each(|&id| size[id as usize] += 1);
        size[0] = 0;
        (open, cut) = touches_border(&ids, count, rect, doc_rect);
        openings = find_openings(&ids, colors, cores, w, h);
        doors.retain(|&(a, b), _| strand_of[a as usize] == 0 && strand_of[b as usize] == 0);
    }

    let mut owner = vec![0u32; count + 1];
    let mut several = vec![false; count + 1];
    let mut neck = vec![0u32; count + 1];
    let mut widest = vec![(0u32, 0u32); count + 1];
    for (&(id, o), &n) in &openings {
        let id = id as usize;
        several[id] = owner[id] != 0;
        owner[id] = o;
        neck[id] += n;
        widest[id] = widest[id].max((n, o));
    }

    // A small piece between two areas is a gap in the outline: share it between them. When it is
    // wide open to one of them, the gap is at the other end.
    // Larger ones are shared when they are bands along the lines and not strands.
    let shared = |id: u32| {
        let k = id as usize;
        id > cores && several[k] && (size[k] <= wedge || neck[k] * gap as u32 >= size[k])
    };
    for i in 0..w * h {
        if near[i] != 0 && shared(ids[i]) {
            let (n, o) = widest[ids[i] as usize];
            let k = ids[i] as usize;
            let one_sided = size[k] <= wedge && n * 4 >= neck[k] * 3;
            ids[i] = if one_sided { o } else { near[i] };
        }
    }
    size.fill(0);
    ids.iter().for_each(|&id| size[id as usize] += 1);
    size[0] = 0;

    let width = label_widths(&ids, &inner_distance(&ids, w, h), count);

    // A corner gets narrower away from its area. A piece that is wider than its opening is a
    // separate shape behind a gap in the outline.
    let mut corner_of = vec![0u32; count + 1];
    let mut band = vec![false; count + 1];
    for id in cores as usize + 1..=count {
        let o = owner[id] as usize;
        let wide_opening = neck[id] * 5 >= width[id] * 4;
        // A band along a line, open on its whole side
        band[id] = neck[id] * width[id] >= size[id] && size[id] > width[id] * width[id] * 3;
        let along_line = neck[id] * width[id] >= size[id];
        let enclosed = !(open[o] || cut[o]);
        if o != 0 && !several[id] && wide_opening && (size[id] <= wedge || along_line || enclosed) {
            corner_of[id] = o as u32;
        }
    }

    // A compact spot with a wide opening is a pocket between texture lines, and so is any spot that
    // is open on its whole width. A strand with a gap in its outline is long, or the gap is small
    // for its size.
    let mut openings_of: BTreeMap<u32, Vec<(u32, u32)>> = BTreeMap::new();
    for (&(a, b), &door) in &doors {
        openings_of.entry(a).or_default().push((b, door));
        openings_of.entry(b).or_default().push((a, door));
    }
    let largest = pocket_size(gap);
    let pockets = openings_of
        .into_iter()
        .filter(|(id, to)| {
            let (own, width) = (size[*id as usize], width[*id as usize]);
            let around = to.iter().map(|&(o, _)| size[o as usize]).max();
            let door = to.iter().map(|&(_, door)| door).max().unwrap_or(0);
            let around = around.unwrap_or(0);
            let compact = own <= width * width * 4 && door * 2 >= width && around >= own * 8;
            let wide_open = door * 4 >= width * 3 && width <= gap as u32 * 2 && around >= own;
            own <= largest && (compact || wide_open)
        })
        .map(|(id, to)| (id, to.into_iter().map(|(o, _)| o).collect()))
        .collect();
    Areas {
        ids,
        count,
        width,
        size,
        open,
        cut,
        corner_of,
        band,
        pockets,
    }
}

/// Pairs of pinched pieces (above `cores`) with nothing but a thin line between them: how many px
/// they run side by side and the sum of the line thickness over these px.
fn contacts_across_lines(
    ids: &[u32],
    cores: u32,
    w: usize,
    h: usize,
) -> BTreeMap<(u32, u32), (u32, u32)> {
    let mut contacts: BTreeMap<(u32, u32), (u32, u32)> = BTreeMap::new();
    let mut scan = |start: usize, step: usize, len: usize| {
        let (mut last, mut line) = (0u32, 0u32);
        for id in (0..len).map(|k| ids[start + k * step]) {
            if id == 0 {
                line += 1;
                continue;
            }
            if last > cores && id > cores && id != last && (1..=LINE_WIDTH).contains(&line) {
                let (contact, sum) = contacts.entry((last.min(id), last.max(id))).or_default();
                *contact += 1;
                *sum += line;
            }
            (last, line) = (id, 0);
        }
    };
    (0..h).for_each(|y| scan(y * w, 1, w));
    (0..w).for_each(|x| scan(x, w, h));
    contacts
}

/// Grows `owner` labels from areas into the barrier, nearest first. Returns the distances.
fn spread_into_barrier(
    owner: &mut [u32],
    barrier: &[u8],
    (w, h): (usize, usize),
    max: u8,
    from: impl Fn(u32) -> bool,
) -> Vec<u8> {
    let mut dist = vec![u8::MAX; w * h];
    let mut frontier = Vec::new();
    for i in 0..w * h {
        if owner[i] != 0 && from(owner[i]) {
            dist[i] = 0;
            if neighbors4(i, w, h).any(|n| barrier[n] != 0) {
                frontier.push(i as u32);
            }
        }
    }
    let mut next = Vec::new();
    for level in 1..=max {
        for &i in &frontier {
            let i = i as usize;
            for n in neighbors4(i, w, h) {
                if barrier[n] != 0 && dist[n] == u8::MAX {
                    dist[n] = level;
                    owner[n] = owner[i];
                    next.push(n as u32);
                }
            }
        }
        frontier.clear();
        std::mem::swap(&mut frontier, &mut next);
        if frontier.is_empty() {
            break;
        }
    }
    dist
}

/// The border two areas share.
#[derive(Clone, Copy)]
struct Border {
    /// Contacts across a line, by its thickness in px
    thickness: [u32; 64],
    line: u32,
    plain: u32,
}

impl Default for Border {
    fn default() -> Self {
        Self {
            thickness: [0; 64],
            line: 0,
            plain: 0,
        }
    }
}

impl Border {
    fn add(&mut self, other: &Border) {
        for (a, b) in self.thickness.iter_mut().zip(&other.thickness) {
            *a += b;
        }
        self.line += other.line;
        self.plain += other.plain;
    }
    fn is_line(&self) -> bool {
        self.line >= 2 && self.line >= self.plain
    }
    /// Median thickness of the line, so its joints with other lines do not count. 0 = no line.
    fn line_thickness(&self) -> f32 {
        let mut seen = 0;
        self.thickness
            .iter()
            .position(|&n| {
                seen += n;
                n > 0 && seen * 2 >= self.line
            })
            .unwrap_or(0) as f32
    }
}

/// Adds small cells that hatching cut off from the selected areas.
fn absorb_hatching(
    selected: &mut [bool],
    areas: &Areas,
    borders: &HashMap<(u32, u32), Border>,
    own_color: &[bool],
    background_size: u32,
    detail: u32,
) {
    let is_background = |id: usize| {
        let area = match areas.corner_of[id] {
            0 => id,
            parent => parent as usize,
        };
        areas.open[area] && areas.size[area] > background_size
    };
    let mut links: Vec<Vec<(usize, Border)>> = vec![Vec::new(); areas.count + 1];
    for (&(a, b), &border) in borders {
        links[a as usize].push((b as usize, border));
        links[b as usize].push((a as usize, border));
    }
    let small: Vec<bool> = (0..=areas.count)
        .map(|id| {
            id != 0
                && areas.size[id] > 0
                && areas.width[id] <= detail
                && !own_color[id]
                && areas.corner_of[id] == 0
                && !areas.open[id]
                && !areas.cut[id]
        })
        .collect();

    // Groups of small cells with nothing but selected areas around them
    let mut seen = vec![false; areas.count + 1];
    let mut group_outline = vec![0.0f32; areas.count + 1];
    for start in 1..=areas.count {
        if !small[start] || selected[start] || seen[start] {
            continue;
        }
        let mut group = vec![start];
        seen[start] = true;
        let (mut enclosed, mut touches) = (true, false);
        let mut outline = Border::default();
        let mut head = 0;
        while head < group.len() {
            let cur = group[head];
            head += 1;
            for &(n, border) in &links[cur] {
                if selected[n] {
                    // Specks are missed spots, larger shapes without a line around are details
                    let joins = border.is_line() || areas.width[cur] <= 3;
                    touches |= joins;
                    enclosed &= joins;
                } else if !small[n] {
                    enclosed = false;
                    if border.is_line() {
                        outline.add(&border);
                    }
                } else if !seen[n] {
                    seen[n] = true;
                    group.push(n);
                }
            }
        }
        for id in group {
            group_outline[id] = outline.line_thickness();
            selected[id] |= enclosed && touches;
        }
    }

    // Other cells, one by one: the line towards the selected side has to be clearly thinner than
    // the outline of the cell, or of its whole group when the cell itself is not at the outline
    let mut queue: Vec<usize> = (1..=areas.count).filter(|&id| selected[id]).collect();
    while let Some(cur) = queue.pop() {
        for &(cell, border) in &links[cur] {
            if selected[cell] || !small[cell] {
                continue;
            }
            // Open to another area, so it is a part of that one
            if links[cell]
                .iter()
                .any(|(n, b)| !selected[*n] && !small[*n] && b.plain > 2 && !b.is_line())
            {
                continue;
            }
            if !border.is_line() {
                // The last few px of a pointed tip are darker, but still the same area
                if areas.width[cell] <= 3 {
                    selected[cell] = true;
                    queue.push(cell);
                }
                continue;
            }
            let outline = links[cell]
                .iter()
                .filter(|(n, b)| !selected[*n] && !small[*n] && b.is_line())
                .map(|(_, b)| b.line_thickness())
                .fold(0.0f32, f32::max);
            let outline = if outline > 0.0 {
                outline
            } else {
                group_outline[cell]
            };
            // A speck inside a thick outline is no way through it for the background
            let mut side = border;
            if areas.size[cur] < 16 {
                let mut outside = Border::default();
                for (n, b) in &links[cell] {
                    if selected[*n] && is_background(*n) && b.is_line() {
                        outside.add(b);
                    }
                }
                if outside.is_line() {
                    side = outside;
                }
            }
            if side.line_thickness() <= outline * 0.6 {
                selected[cell] = true;
                queue.push(cell);
            }
        }
    }
}

/// Color sums (premultiplied RGB, alpha) of every area on the target layer.
fn area_color_sums(target: &[u8], areas: &Areas) -> Vec<[u64; 4]> {
    let mut sum = vec![[0u64; 4]; areas.count + 1];
    for (&id, p) in areas.ids.iter().zip(target.chunks_exact(4)) {
        let s = &mut sum[id as usize];
        for k in 0..3 {
            s[k] += u64::from(p[k]) * u64::from(p[3]);
        }
        s[3] += u64::from(p[3]);
    }
    sum
}

/// Areas that are already painted on the target layer, but in none of the colors of the selected
/// areas.
fn painted_in_other_colors(sum: &[[u64; 4]], areas: &Areas, selected: &[bool]) -> Vec<bool> {
    // None = empty or mostly empty
    let color = |id: usize| {
        let [r, g, b, a] = sum[id];
        let size = u64::from(areas.size[id]);
        (size > 0 && a >= size * 200).then(|| [r / a, g / a, b / a].map(|v| v as i32))
    };
    let mut current: Vec<Option<[i32; 3]>> = Vec::new();
    for id in (1..=areas.count).filter(|&id| selected[id] && areas.size[id] > 0) {
        let c = color(id);
        if !current.contains(&c) {
            current.push(c);
        }
    }
    let close = |a: [i32; 3], b: [i32; 3]| (0..3).all(|k| (a[k] - b[k]).abs() <= 16);
    (0..=areas.count)
        .map(|id| {
            id != 0 && color(id).is_some_and(|c| !current.iter().flatten().any(|&o| close(c, o)))
        })
        .collect()
}

/// How far (px) the analyzed window reaches around the trail. The last level is the whole canvas.
const WINDOW_PADS: [i32; 2] = [256, 1024];
const WHOLE_CANVAS: usize = WINDOW_PADS.len();

/// Everything known about a window of the drawing before looking at the trail. This is nearly all
/// of the work, so it is kept between the previews of a stroke, its commit and the next strokes.
struct Scene {
    key: u64,
    rect: RectI32,
    level: usize,
    pm: Vec<[u8; 4]>,
    barrier: Vec<u8>,
    areas: Areas,
    /// Nearest area of every pixel, lines included, and the distance to it
    owner: Vec<u32>,
    dist: Vec<u8>,
    /// Mean brightness of every area
    keys: Vec<i32>,
    /// The lines between neighboring areas
    borders: HashMap<(u32, u32), Border>,
    /// Colors of the target layer, and the state of the layer they were read from
    target_colors: Option<(u64, Vec<[u64; 4]>)>,
    fill: Option<SceneFill>,
}

/// The last fill computed for a scene. Most moves of the brush do not cross a new area.
struct SceneFill {
    selected: Vec<bool>,
    options: (u32, i32, bool),
    coverage: Vec<u8>,
    serial: u32,
}

/// Keeps the analyzed drawing between Easy Fill calls. It is checked against the document every
/// time, so it never has to be cleared for correctness, only to free its memory.
#[derive(Default)]
pub struct EasyFillCache {
    scene: Option<Scene>,
    serial: u32,
}

impl EasyFillCache {
    pub fn clear(&mut self) {
        self.scene = None;
    }
}

fn hash_layer(layer: &LayerNode, pixels: bool, hasher: &mut DefaultHasher) {
    let meta = LayerNodeMeta {
        thumbnail_url: None,
        mask_thumbnail_url: None,
        vector_strokes: None,
        ..layer.meta.clone()
    };
    serde_json::to_string(&meta).ok().hash(hasher);
    layer.grid.mask_version.hash(hasher);
    if pixels {
        layer.grid.layer_version.hash(hasher);
    }
}

/// Changes with everything a scene depends on.
fn scene_key(doc: &Document, params: &EasyFillParams, layer_id: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    (&doc.id, doc.dimensions.width, doc.dimensions.height).hash(&mut hasher);
    (params.tolerance, params.close_gap, params.detail > 0).hash(&mut hasher);
    std::mem::discriminant(&params.refer_mode).hash(&mut hasher);
    // Without visible reference layers all layers are used
    let only_reference = params.refer_mode == FillReferMode::ReferReference
        && doc.layers.iter().any(|l| {
            (l.meta.layer_type.has_tiles() || l.meta.layer_type == LayerType::Adjustment)
                && doc.is_layer_effectively_visible(&l.meta.id)
                && is_layer_or_ancestor_reference(doc, l)
        });
    for layer in &doc.layers {
        let pixels = match params.refer_mode {
            FillReferMode::ReferActive => layer.meta.id == layer_id,
            _ => !only_reference || is_layer_or_ancestor_reference(doc, layer),
        };
        pixels.hash(&mut hasher);
        hash_layer(layer, pixels, &mut hasher);
    }
    hasher.finish()
}

/// Bounding box of the trail without the brush size.
fn trail_bounds(points: &[[f32; 2]]) -> RectI32 {
    let mut min = [f32::INFINITY; 2];
    let mut max = [f32::NEG_INFINITY; 2];
    for p in points {
        for k in 0..2 {
            min[k] = min[k].min(p[k]);
            max[k] = max[k].max(p[k]);
        }
    }
    RectI32::new(
        min[0].floor() as i32,
        min[1].floor() as i32,
        (max[0] - min[0]).ceil() as u32 + 1,
        (max[1] - min[1]).ceil() as u32 + 1,
    )
}

fn grow(r: RectI32, pad: i32) -> RectI32 {
    RectI32::new(
        r.x - pad,
        r.y - pad,
        r.width + pad as u32 * 2,
        r.height + pad as u32 * 2,
    )
}

impl Scene {
    fn build(
        doc: &Document,
        params: &EasyFillParams,
        layer_id: &str,
        (key, level, rect): (u64, usize, RectI32),
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<Self, String> {
        let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
        let (w, h) = (rect.width as usize, rect.height as usize);
        let total = w * h;
        let tol = i32::from(params.tolerance).max(2);
        let pm = to_premul(&build_reference_rgba(
            doc,
            layer_id,
            params.refer_mode,
            rect,
            scratch,
        )?);
        let (colors, color_count) = segment_flat_colors(&pm, w, h, tol);
        let barrier = build_barrier(&pm, &colors, color_count, (w, h), tol);
        let areas = build_areas(
            &colors,
            &barrier,
            params.close_gap.min(40) as usize,
            params.detail > 0,
            rect,
            doc_rect,
        );
        drop(colors);

        // Nearest area of every line pixel, and the lines between neighboring areas
        let mut owner = areas.ids.clone();
        let dist = spread_into_barrier(&mut owner, &barrier, (w, h), MAX_LINE_DEPTH, |_| true);
        let mut key_sum = vec![(0i64, 0i64); areas.count + 1];
        for (&id, &p) in areas.ids.iter().zip(&pm) {
            let k = &mut key_sum[id as usize];
            k.0 += i64::from(brightness(p));
            k.1 += 1;
        }
        let keys: Vec<i32> = key_sum.iter().map(|k| (k.0 / k.1.max(1)) as i32).collect();
        let mut borders: HashMap<(u32, u32), Border> = HashMap::new();
        for i in 0..total {
            let a = owner[i];
            if a == 0 {
                continue;
            }
            let right = (i % w + 1 < w).then_some(i + 1);
            let down = (i + w < total).then_some(i + w);
            for n in [right, down].into_iter().flatten() {
                let b = owner[n];
                if b == 0 || a == b {
                    continue;
                }
                let border = borders.entry((a.min(b), a.max(b))).or_default();
                let ink = brightness(pm[i]).min(brightness(pm[n]));
                let thickness = u32::from(dist[i]) + u32::from(dist[n]);
                if thickness > 0 && ink < keys[a as usize].min(keys[b as usize]) - 10 {
                    border.line += 1;
                    border.thickness[thickness.min(63) as usize] += 1;
                } else {
                    border.plain += 1;
                }
            }
        }
        Ok(Self {
            key,
            rect,
            level,
            pm,
            barrier,
            areas,
            owner,
            dist,
            keys,
            borders,
            target_colors: None,
            fill: None,
        })
    }

    /// The areas a trail fills, or None when it crosses none.
    fn select(
        &mut self,
        doc: &Document,
        params: &EasyFillParams,
        layer_id: &str,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<Option<Selected>, String> {
        let areas = &self.areas;
        let w = self.rect.width as usize;

        // Crossed areas. The background has to be crossed by the middle of the brush, so a wide
        // brush that peeks over the outline does not flood it.
        let radius = params.brush_radius.clamp(0.5, 256.0);
        let reach = grow(trail_bounds(&params.points), radius.ceil() as i32 + 1);
        let near = reach.intersect(self.rect);
        if near.is_empty() {
            return Ok(None);
        }
        let mut trail = rasterize_trail(&params.points, radius, near);
        let mut middle = rasterize_trail(&params.points, radius.min(1.0), near);
        if let Some(sel) = doc.selection.as_ref().filter(|s| !s.is_empty()) {
            for (i, &s) in sel.read_rect(near).iter().enumerate() {
                if s == 0 {
                    trail[i] = 0;
                    middle[i] = 0;
                }
            }
        }
        let mut hits = vec![0u32; areas.count + 1];
        let mut middle_hits = vec![0u32; areas.count + 1];
        let near_w = near.width as usize;
        for y in 0..near.height as usize {
            let row = (y + (near.y - self.rect.y) as usize) * w + (near.x - self.rect.x) as usize;
            for x in 0..near_w {
                let id = areas.ids[row + x] as usize;
                hits[id] += u32::from(trail[y * near_w + x]);
                middle_hits[id] += u32::from(middle[y * near_w + x]);
            }
        }
        // Small spots at the canvas border are cropped corners of the drawing, not the background
        let largest_corner = pocket_size(params.close_gap.min(40) as usize);
        let is_background = |id: usize| areas.open[id] && areas.size[id] > largest_corner;
        let mut selected = vec![false; areas.count + 1];
        for id in 1..=areas.count {
            if areas.size[id] == 0 {
                continue;
            }
            let parent = areas.corner_of[id] as usize;
            let background = is_background(id) || is_background(parent);
            if areas.band[id] && is_background(parent) {
                // The brush slipped over the outline by a few px
                continue;
            }
            if middle_hits[id] > 0 || (!background && hits[id] >= areas.size[id].min(3)) {
                let own = if parent != 0 && !is_background(parent) {
                    parent
                } else {
                    id
                };
                selected[own] = true;
            }
        }
        for id in 1..=areas.count {
            selected[id] |= areas.corner_of[id] != 0 && selected[areas.corner_of[id] as usize];
        }
        if !selected.contains(&true) {
            return Ok(None);
        }
        // Small spots the artist already painted in another color stay as they are
        let layer = doc
            .layer(layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let mut hasher = DefaultHasher::new();
        hash_layer(layer, true, &mut hasher);
        let target_key = hasher.finish();
        if self.target_colors.as_ref().map(|t| t.0) != Some(target_key) {
            let refer = FillReferMode::ReferActive;
            let target = build_reference_rgba(doc, layer_id, refer, self.rect, scratch)?;
            self.target_colors = Some((target_key, area_color_sums(&target, areas)));
        }
        let colors = self.target_colors.as_ref().map_or(&[][..], |t| &t.1);
        let own_color = painted_in_other_colors(colors, areas, &selected);
        // Pockets that open into nothing but the selected areas and other such pockets
        loop {
            let mut changed = false;
            for (&id, to) in &areas.pockets {
                let inside = |&o: &u32| selected[o as usize] || areas.pockets.contains_key(&o);
                if !selected[id as usize]
                    && !own_color[id as usize]
                    && to.iter().all(inside)
                    && to.iter().any(|&o| selected[o as usize])
                {
                    selected[id as usize] = true;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        for id in 1..=areas.count {
            selected[id] |= areas.corner_of[id] != 0 && selected[areas.corner_of[id] as usize];
        }
        let cut = (1..=areas.count).any(|id| selected[id] && areas.cut[id]);
        let detail = params.detail.min(40);
        if detail > 0 {
            absorb_hatching(
                &mut selected,
                areas,
                &self.borders,
                &own_color,
                largest_corner,
                detail,
            );
        }
        Ok(Some(Selected {
            areas: selected,
            cut,
        }))
    }

    /// Computes the fill of the selected areas, unless it is the one from the last call.
    fn cover(&mut self, selected: Vec<bool>, params: &EasyFillParams, serial: &mut u32) {
        let detail = params.detail.min(40);
        let options = (detail, params.area_scale, params.anti_alias);
        if let Some(fill) = &self.fill {
            if fill.selected == selected && fill.options == options {
                return;
            }
        }
        let (w, h) = (self.rect.width as usize, self.rect.height as usize);
        let (barrier, dist, owner) = (&self.barrier, &self.dist, &self.owner);

        // Thickness of the outline around the selected areas
        let mut outline = Border::default();
        for (&(a, b), border) in &self.borders {
            if selected[a as usize] != selected[b as usize] && border.is_line() {
                outline.add(border);
            }
        }
        let outline = (outline.line_thickness() * 1.25 + 1.0).clamp(3.0, 60.0) as u8;

        // Lines inside the selected areas are far from any other area. The outline is not: it only
        // gets `area_scale` px of the fill.
        let expand = params.area_scale.clamp(0, 20) as u8;
        let under = if detail > 0 {
            (detail / 2 + 1) as u8
        } else {
            0
        };
        let mut other = self.areas.ids.clone();
        let other_dist = spread_into_barrier(&mut other, barrier, (w, h), under + outline, |id| {
            !selected[id as usize]
        });
        drop(other);
        let mut mask: Vec<u8> = (0..w * h)
            .into_par_iter()
            .map(|i| {
                if !selected[owner[i] as usize] {
                    return 0;
                }
                let d = dist[i];
                let inside = d <= under && other_dist[i] >= d.saturating_add(outline);
                u8::from(barrier[i] == 0 || d <= expand || inside)
            })
            .collect();
        if params.area_scale < 0 {
            let r = params.area_scale.unsigned_abs().min(20) as usize;
            mask = erode_1d_vert(&erode_1d_horiz(&mask, w, h, r), w, h, r);
        }
        *serial = serial.wrapping_add(1).max(1);
        self.fill = Some(SceneFill {
            coverage: binary_mask_to_coverage(&mask, barrier, None, w, h, params.anti_alias),
            selected,
            options,
            serial: *serial,
        });
    }

    /// Lines drawn on the target layer or below it would disappear under the fill: keep them.
    fn keep_own_lines(
        &self,
        coverage: &mut [u8],
        doc: &Document,
        params: &EasyFillParams,
        layer_id: &str,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(), String> {
        let (rect, pm) = (self.rect, &self.pm);
        let (w, h) = (rect.width as usize, rect.height as usize);
        let top = doc
            .layer_index(layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        let is_reference = |l: &LayerNode| is_layer_or_ancestor_reference(doc, l);
        if params.refer_mode == FillReferMode::ReferReference
            && doc.layers.iter().any(is_reference)
            && !doc.layers[top..].iter().any(is_reference)
        {
            return Ok(());
        }
        let Some((x0, y0, x1, y1)) = used_bounds(coverage, w) else {
            return Ok(());
        };
        let used = RectI32::new(
            rect.x + x0 as i32,
            rect.y + y0 as i32,
            (x1 - x0 + 1) as u32,
            (y1 - y0 + 1) as u32,
        );
        // Lines below a Multiply layer show through it, only its own ones can be painted over
        let see_through = matches!(
            doc.layers[top].meta.blend_mode,
            BlendMode::Multiply | BlendMode::Darken | BlendMode::LinearBurn | BlendMode::ColorBurn
        );
        let below = to_premul(&if see_through {
            build_reference_rgba(doc, layer_id, FillReferMode::ReferActive, used, scratch)?
        } else {
            composite_document_rect_rgba(doc, used, CompositeLayerFilter::UpToLayer(top), scratch)?
        });
        let used_w = x1 - x0 + 1;
        coverage
            .par_iter_mut()
            .enumerate()
            .filter(|(i, c)| **c > 0 && self.barrier[*i] != 0)
            .for_each(|(i, c)| {
                let base = self.keys[self.owner[i] as usize];
                let ink = base - brightness(pm[i]);
                let darkest = neighbors4(i, w, h)
                    .map(|n| base - brightness(pm[n]))
                    .fold(ink, i32::max);
                let under = below[(i / w - y0) * used_w + i % w - x0];
                // The soft rim of a line may be painted over, its body may not
                if ink > 10
                    && ink * 2 > darkest
                    && diff(over_white(under), over_white(pm[i])) <= (ink / 2).min(48)
                {
                    *c = 0;
                }
            });
        Ok(())
    }
}

struct Selected {
    areas: Vec<bool>,
    /// A selected area leaves the window.
    cut: bool,
}

/// Bounds (x0, y0, x1, y1), all inclusive, of the pixels that are not 0.
fn used_bounds(pixels: &[u8], w: usize) -> Option<(usize, usize, usize, usize)> {
    pixels
        .par_chunks(w)
        .enumerate()
        .filter_map(|(y, row)| {
            let x0 = row.iter().position(|&v| v != 0)?;
            let x1 = row.iter().rposition(|&v| v != 0)?;
            Some((x0, y, x1, y))
        })
        .reduce_with(|a, b| (a.0.min(b.0), a.1.min(b.1), a.2.max(b.2), a.3.max(b.3)))
}

/// The scene around the trail: the kept one if it still fits, or a new one.
fn scene_for<'a>(
    slot: &'a mut Option<Scene>,
    doc: &Document,
    params: &EasyFillParams,
    layer_id: &str,
    min_level: usize,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<&'a mut Scene, String> {
    let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    let bounds = trail_bounds(&params.points);
    let key = scene_key(doc, params, layer_id);
    let margin = params.brush_radius.clamp(0.5, 256.0).ceil() as i32 + 32;
    let needed = grow(bounds, margin).intersect(doc_rect);
    let mut level = min_level.min(WHOLE_CANVAS);
    let mut fits = false;
    if let Some(s) = slot.as_ref().filter(|s| s.key == key) {
        fits = s.level >= level && needed.intersect(s.rect) == needed;
        level = level.max(s.level);
    }
    if !fits {
        // Free the old one first, they are large
        *slot = None;
        let window = WINDOW_PADS
            .get(level)
            .map(|&pad| grow(bounds, pad.max(margin)).intersect(doc_rect));
        let area = |r: RectI32| u64::from(r.width) * u64::from(r.height);
        // Growing the window once more would cost nearly as much as the whole canvas
        let rect = window.filter(|&r| !r.is_empty() && area(r) * 5 < area(doc_rect) * 2);
        let place = match rect {
            Some(rect) => (key, level, rect),
            None => (key, WHOLE_CANVAS, doc_rect),
        };
        *slot = Some(Scene::build(doc, params, layer_id, place, scratch)?);
    }
    slot.as_mut()
        .ok_or_else(|| "Easy Fill has no scene".to_string())
}

fn is_off_canvas(doc: &Document, params: &EasyFillParams) -> bool {
    let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    params.points.is_empty()
        || doc_rect.is_empty()
        || !params.points.iter().flatten().all(|v| v.is_finite())
        || grow(trail_bounds(&params.points), WINDOW_PADS[0])
            .intersect(doc_rect)
            .is_empty()
}

/// Fills every area crossed by the brush trail `params.points`, whatever is painted there.
pub fn easy_fill_document(
    doc: &mut Document,
    params: &EasyFillParams,
    cache: &mut EasyFillCache,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<FillOutcome, String> {
    let layer_id = resolve_target_layer_id(doc, params.layer_id.as_deref())?;
    let nothing = FillOutcome {
        modified: false,
        layer_id: layer_id.clone(),
        dirty_rect: RectI32::empty(),
        filled_pixels: 0,
    };
    if is_off_canvas(doc, params) {
        return Ok(nothing);
    }
    let fill_rgba = parse_hex_rgba8(&params.color).unwrap_or([0, 0, 0, 255]);

    // Most strokes stay local, only a filled background needs the whole canvas
    let mut level = 0;
    loop {
        let scene = scene_for(&mut cache.scene, doc, params, &layer_id, level, scratch)?;
        let Some(selected) = scene.select(doc, params, &layer_id, scratch)? else {
            return Ok(nothing);
        };
        if selected.cut && scene.level < WHOLE_CANVAS {
            level = scene.level + 1;
            continue;
        }
        scene.cover(selected.areas, params, &mut cache.serial);
        let Some(fill) = &scene.fill else {
            return Ok(nothing);
        };
        let mut coverage = fill.coverage.clone();
        scene.keep_own_lines(&mut coverage, doc, params, &layer_id, scratch)?;
        return commit_fill_coverage_mask(
            doc,
            &layer_id,
            scene.rect,
            &coverage,
            fill_rgba,
            params.opacity,
            "fill",
            "Easy Fill",
            scratch,
        );
    }
}

/// Preview pixels from this value on are the contour of the filled areas.
pub const PREVIEW_CONTOUR: u8 = 255;

/// What a trail is going to fill, for showing it while the brush is still down.
#[derive(Debug, Clone, Default)]
pub struct EasyFillPreview {
    /// Changes with the filled areas. 0 = nothing is filled.
    pub serial: u32,
    /// The areas go on outside of the analyzed window. Ask again with `grow` for the rest.
    pub partial: bool,
    /// Where the mask goes on the canvas
    pub rect: RectI32,
    pub width: u32,
    pub height: u32,
    /// 0 = not filled, up to 254 = how much, 255 = contour. Empty when `known_serial` is current.
    pub mask: Vec<u8>,
}

/// How the preview is going to be shown.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EasyFillPreviewOptions {
    /// Look further than last time, after a partial preview of the same stroke.
    #[serde(default)]
    pub grow: bool,
    /// The preview the caller already has (0 = none).
    #[serde(default)]
    pub known_serial: u32,
    /// Width of the contour in canvas px.
    pub contour: f32,
    /// The mask is scaled down to this many px per side.
    pub max_size: u32,
}

/// The areas `easy_fill_document` would fill with the same parameters.
pub fn easy_fill_preview(
    doc: &Document,
    params: &EasyFillParams,
    options: &EasyFillPreviewOptions,
    cache: &mut EasyFillCache,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<EasyFillPreview, String> {
    let layer_id = resolve_target_layer_id(doc, params.layer_id.as_deref())?;
    if is_off_canvas(doc, params) {
        return Ok(EasyFillPreview::default());
    }
    let level = match &cache.scene {
        _ if !options.grow => 0,
        Some(scene) => scene.level + 1,
        None => 1,
    };
    let scene = scene_for(&mut cache.scene, doc, params, &layer_id, level, scratch)?;
    let Some(selected) = scene.select(doc, params, &layer_id, scratch)? else {
        return Ok(EasyFillPreview::default());
    };
    let partial = selected.cut && scene.level < WHOLE_CANVAS;
    scene.cover(selected.areas, params, &mut cache.serial);
    let Some(fill) = &scene.fill else {
        return Ok(EasyFillPreview::default());
    };
    let mut preview = EasyFillPreview {
        serial: fill.serial,
        partial,
        ..EasyFillPreview::default()
    };
    if fill.serial == options.known_serial {
        return Ok(preview);
    }

    let (w, rect) = (scene.rect.width as usize, scene.rect);
    let Some((x0, y0, x1, y1)) = used_bounds(&fill.coverage, w) else {
        return Ok(EasyFillPreview::default());
    };
    let used = RectI32::new(
        rect.x + x0 as i32,
        rect.y + y0 as i32,
        (x1 - x0 + 1) as u32,
        (y1 - y0 + 1) as u32,
    );
    // What the commit is going to leave out
    let selection = doc.selection.as_ref().filter(|s| !s.is_empty());
    let selection = selection.map(|s| s.read_rect(used));
    let layer = doc
        .layer(&layer_id)
        .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
    let locked = layer.meta.alpha_locked.unwrap_or(false);
    let locked = locked
        .then(|| layer.grid.read_rgba8_rect(used, false, scratch))
        .transpose()?;

    let step = used
        .width
        .max(used.height)
        .div_ceil(options.max_size.max(16)) as usize;
    let (uw, uh) = (used.width as usize, used.height as usize);
    let (mw, mh) = (uw.div_ceil(step), uh.div_ceil(step));
    let mut mask = vec![0u8; mw * mh];
    mask.par_chunks_mut(mw).enumerate().for_each(|(my, row)| {
        let ys = my * step..((my + 1) * step).min(uh);
        for (mx, out) in row.iter_mut().enumerate() {
            let xs = mx * step..((mx + 1) * step).min(uw);
            let count = (ys.len() * xs.len()) as u32;
            let mut sum = 0u32;
            for y in ys.clone() {
                for x in xs.clone() {
                    let mut c = u32::from(fill.coverage[(y + y0) * w + x + x0]);
                    if let Some(s) = &selection {
                        c = c * u32::from(s[y * uw + x]) / 255;
                    }
                    if let Some(l) = &locked {
                        c = c * u32::from(l[(y * uw + x) * 4 + 3]) / 255;
                    }
                    sum += c;
                }
            }
            *out = (sum / count).min(254) as u8;
        }
    });
    // The contour lies inside, on the last px that get painted. The mask ends where the areas do,
    // except at the end of the window: what goes on there has no contour.
    let r = ((options.contour / step as f32).round() as usize).clamp(1, 24);
    let (pw, ph) = (mw + 2, mh + 2);
    let mut solid = vec![0u8; pw * ph];
    let window_edge = [
        x0 == 0 && rect.x > 0,
        y0 == 0 && rect.y > 0,
        x1 + 1 == w && rect.right() < doc.dimensions.width as i32,
        y1 + 1 == rect.height as usize && rect.bottom() < doc.dimensions.height as i32,
    ];
    for py in 0..ph {
        for px in 0..pw {
            let outside = (px == 0 && !window_edge[0])
                || (py == 0 && !window_edge[1])
                || (px == pw - 1 && !window_edge[2])
                || (py == ph - 1 && !window_edge[3]);
            let (x, y) = (px.clamp(1, mw) - 1, py.clamp(1, mh) - 1);
            solid[py * pw + px] = u8::from(!outside && mask[y * mw + x] >= 96);
        }
    }
    let inner = erode_1d_vert(&erode_1d_horiz(&solid, pw, ph, r), pw, ph, r);
    mask.par_chunks_mut(mw).enumerate().for_each(|(y, row)| {
        for (x, m) in row.iter_mut().enumerate() {
            let i = (y + 1) * pw + x + 1;
            if solid[i] != 0 && inner[i] == 0 {
                *m = PREVIEW_CONTOUR;
            }
        }
    });
    preview.rect = RectI32::new(used.x, used.y, (mw * step) as u32, (mh * step) as u32);
    (preview.width, preview.height, preview.mask) = (mw as u32, mh as u32, mask);
    Ok(preview)
}
