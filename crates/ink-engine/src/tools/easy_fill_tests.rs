//! Easy Fill Brush on small anti-aliased drawings: strands, hatching, recoloring, gaps.

use crate::document::{BlendMode, CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta};
use crate::tiles::RectI32;
use crate::tools::{
    easy_fill_document, easy_fill_preview, EasyFillCache, EasyFillParams, EasyFillPreview,
    EasyFillPreviewOptions, FillOutcome, FillReferMode,
};

const RED: [u8; 4] = [0xe0, 0x30, 0x40, 255];
const BLUE: [u8; 4] = [0x30, 0x60, 0xe0, 255];
const BLACK: [u8; 4] = [0, 0, 0, 255];

/// White paper, an empty "flat" layer and a "line" layer above it.
fn make_doc(w: u32, h: u32) -> Document {
    let mut doc = Document::new_blank(
        "easy",
        "easy",
        CanvasDimensions {
            width: w,
            height: h,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        50,
    );
    doc.add_layer(
        LayerNodeMeta::new_raster("flat", "Flat"),
        Some(0),
        false,
        false,
    );
    doc.add_layer(
        LayerNodeMeta::new_raster("line", "Line"),
        Some(0),
        false,
        false,
    );
    doc
}

fn read(doc: &Document, layer: &str) -> Vec<u8> {
    let rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    doc.layer(layer)
        .unwrap()
        .grid
        .read_rgba8_rect(rect, false, None)
        .unwrap()
}

fn write(doc: &mut Document, layer: &str, buf: &[u8]) {
    let rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    doc.layer_mut(layer)
        .unwrap()
        .grid
        .write_rgba8_rect(buf, rect, 128, None)
        .unwrap();
}

/// Anti-aliased polyline.
fn draw(doc: &mut Document, layer: &str, pts: &[[f32; 2]], width: f32, color: [u8; 4]) {
    let (w, h) = (
        doc.dimensions.width as usize,
        doc.dimensions.height as usize,
    );
    let mut buf = read(doc, layer);
    for y in 0..h {
        for x in 0..w {
            let (px, py) = (x as f32 + 0.5, y as f32 + 0.5);
            let d = pts
                .windows(2)
                .map(|s| {
                    let (dx, dy) = (s[1][0] - s[0][0], s[1][1] - s[0][1]);
                    let t = ((px - s[0][0]) * dx + (py - s[0][1]) * dy) / (dx * dx + dy * dy);
                    let t = t.clamp(0.0, 1.0);
                    (px - s[0][0] - dx * t).hypot(py - s[0][1] - dy * t)
                })
                .fold(f32::MAX, f32::min);
            let cov = (width / 2.0 + 0.5 - d).clamp(0.0, 1.0);
            let o = (y * w + x) * 4;
            let da = f32::from(buf[o + 3]) / 255.0;
            let out_a = cov + da * (1.0 - cov);
            if cov > 0.0 {
                for k in 0..3 {
                    let v = f32::from(color[k]) * cov + f32::from(buf[o + k]) * da * (1.0 - cov);
                    buf[o + k] = (v / out_a).round() as u8;
                }
                buf[o + 3] = (out_a * 255.0).round() as u8;
            }
        }
    }
    write(doc, layer, &buf);
}

fn ring(cx: f32, cy: f32, r: f32) -> Vec<[f32; 2]> {
    (0..=72)
        .map(|i| {
            let a = i as f32 / 72.0 * std::f32::consts::TAU;
            [cx + r * a.cos(), cy + r * a.sin()]
        })
        .collect()
}

fn params(points: &[[f32; 2]], radius: f32, color: [u8; 4]) -> EasyFillParams {
    EasyFillParams {
        points: points.to_vec(),
        brush_radius: radius,
        color: format!("#{:02x}{:02x}{:02x}", color[0], color[1], color[2]),
        tolerance: 32,
        close_gap: 10,
        area_scale: 1,
        detail: 8,
        anti_alias: true,
        opacity: 1.0,
        refer_mode: FillReferMode::ReferReference,
        layer_id: Some("flat".into()),
    }
}

fn preview(
    doc: &Document,
    p: &EasyFillParams,
    cache: &mut EasyFillCache,
    (grow, known_serial): (bool, u32),
) -> EasyFillPreview {
    let options = EasyFillPreviewOptions {
        grow,
        known_serial,
        contour: 1.0,
        max_size: 4096,
    };
    easy_fill_preview(doc, p, &options, cache, None).unwrap()
}

/// Fills the way the app does, after a preview. A fill without one has to give the same.
fn fill(doc: &mut Document, p: &EasyFillParams) -> FillOutcome {
    let mut cache = EasyFillCache::default();
    let mut direct = doc.clone_cow_snapshot_for_tool();
    let shown = preview(doc, p, &mut cache, (false, 0));
    let out = easy_fill_document(doc, p, &mut cache, None).unwrap();
    let same = easy_fill_document(&mut direct, p, &mut EasyFillCache::default(), None).unwrap();
    assert_eq!(out.filled_pixels, same.filled_pixels);
    assert!(shown.serial != 0 || !out.modified);
    assert!(read(doc, "flat") == read(&direct, "flat"));
    out
}

fn px(doc: &Document, layer: &str, x: i32, y: i32) -> [u8; 4] {
    let buf = doc
        .layer(layer)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(x, y, 1, 1), false, None)
        .unwrap();
    [buf[0], buf[1], buf[2], buf[3]]
}

/// Pixels of the "flat" layer inside the circle that are not `color`. With `visible`, pixels
/// covered by the lines above do not count.
fn holes(doc: &Document, (cx, cy, r): (f32, f32, f32), color: [u8; 4], visible: bool) -> usize {
    let w = doc.dimensions.width as usize;
    let line = read(doc, "line");
    read(doc, "flat")
        .chunks_exact(4)
        .enumerate()
        .filter(|(i, p)| {
            let (x, y) = ((i % w) as f32 + 0.5, (i / w) as f32 + 0.5);
            let covered = visible && line[i * 4 + 3] > 200;
            (x - cx).hypot(y - cy) < r && !covered && **p != color
        })
        .count()
}

/// Painted pixels of `layer` outside of the circle.
fn spill(doc: &Document, layer: &str, (cx, cy, r): (f32, f32, f32)) -> usize {
    let w = doc.dimensions.width as usize;
    read(doc, layer)
        .chunks_exact(4)
        .enumerate()
        .filter(|(i, p)| {
            let (x, y) = ((i % w) as f32 + 0.5, (i / w) as f32 + 0.5);
            (x - cx).hypot(y - cy) > r && p[3] > 0
        })
        .count()
}

/// Five strands side by side, 4 px outlines. Returns the x centers.
fn draw_strands(doc: &mut Document, layer: &str, pitch: f32) -> Vec<i32> {
    let x0 = 40.0;
    for i in 0..=5 {
        let x = x0 + i as f32 * pitch;
        draw(doc, layer, &[[x, 40.0], [x + 6.0, 200.0]], 4.0, BLACK);
    }
    let end = x0 + 5.0 * pitch;
    draw(doc, layer, &[[x0, 40.0], [end, 40.0]], 4.0, BLACK);
    draw(
        doc,
        layer,
        &[[x0 + 6.0, 200.0], [end + 6.0, 200.0]],
        4.0,
        BLACK,
    );
    (0..5)
        .map(|i| (x0 + 3.0 + (i as f32 + 0.5) * pitch) as i32)
        .collect()
}

#[test]
fn one_stroke_fills_every_crossed_strand_and_nothing_else() {
    // 13 px pitch leaves 9 px strands, narrower than the 10 px gap closing
    for (pitch, mode) in [
        (24.0, FillReferMode::ReferAll),
        (24.0, FillReferMode::ReferReference),
        (13.0, FillReferMode::ReferAll),
    ] {
        let mut doc = make_doc(240, 240);
        doc.layer_mut("line").unwrap().meta.is_reference = Some(true);
        let xs = draw_strands(&mut doc, "line", pitch);
        let mut p = params(&[[xs[0] as f32, 118.0], [xs[3] as f32, 122.0]], 3.0, RED);
        p.refer_mode = mode;
        assert!(fill(&mut doc, &p).modified);
        for (i, &x) in xs.iter().enumerate() {
            for y in [50, 120, 190] {
                let x = x + (y - 120) * 6 / 160;
                let want = if i < 4 { RED } else { [0; 4] };
                assert_eq!(
                    px(&doc, "flat", x, y),
                    want,
                    "pitch {pitch} strand {i} y {y}"
                );
            }
        }
        assert_eq!(px(&doc, "flat", 10, 10)[3], 0, "background");
        assert_eq!(px(&doc, "flat", 225, 120)[3], 0, "background");
    }
}

#[test]
fn hatching_does_not_stop_the_fill() {
    let circle = (120.0, 120.0, 80.0);
    for cross in [false, true] {
        let mut doc = make_doc(240, 240);
        // Thin hatching from edge to edge, so it really cuts the circle into cells
        for i in -7..=7 {
            let d = i as f32 * 10.0;
            let half = (80.0f32 * 80.0 - d * d).sqrt();
            draw(
                &mut doc,
                "line",
                &[[120.0 + d, 120.0 - half], [120.0 + d, 120.0 + half]],
                1.5,
                BLACK,
            );
            if cross {
                draw(
                    &mut doc,
                    "line",
                    &[[120.0 - half, 120.0 + d], [120.0 + half, 120.0 + d]],
                    1.5,
                    BLACK,
                );
            }
        }
        draw(&mut doc, "line", &ring(120.0, 120.0, 80.0), 5.0, BLACK);
        let trail = [[60.0, 118.0], [180.0, 122.0]];
        fill(&mut doc, &params(&trail, 6.0, RED));
        assert_eq!(
            holes(&doc, (120.0, 120.0, 76.0), RED, true),
            0,
            "cross {cross}"
        );
        assert_eq!(
            holes(&doc, (120.0, 120.0, 69.0), RED, false),
            0,
            "cross {cross}"
        );
        assert_eq!(spill(&doc, "flat", circle), 0, "cross {cross}");
    }
}

#[test]
fn loose_texture_lines_are_painted_under() {
    let mut doc = make_doc(240, 240);
    draw(&mut doc, "line", &ring(120.0, 120.0, 80.0), 5.0, BLACK);
    for i in 0..9 {
        let x = 90.0 + i as f32 * 6.0;
        draw(
            &mut doc,
            "line",
            &[[x, 90.0], [x + 10.0, 140.0]],
            2.0,
            BLACK,
        );
    }
    draw(&mut doc, "line", &ring(100.0, 165.0, 3.0), 2.0, BLACK);
    let p = params(&[[60.0, 100.0], [70.0, 130.0]], 6.0, RED);
    fill(&mut doc, &p);
    assert_eq!(holes(&doc, (120.0, 120.0, 76.0), RED, false), 0);
    assert_eq!(spill(&doc, "flat", (120.0, 120.0, 80.0)), 0);
}

#[test]
fn recolors_painted_areas_and_leaves_the_neighbors() {
    let mut doc = make_doc(240, 240);
    let xs = draw_strands(&mut doc, "line", 24.0);
    let (first, last) = ([xs[0] as f32, 120.0], [xs[4] as f32, 120.0]);
    fill(&mut doc, &params(&[first, last], 4.0, RED));
    let steps = doc.history.len();
    let p = params(&[[xs[1] as f32, 120.0], [xs[2] as f32, 120.0]], 4.0, BLUE);
    fill(&mut doc, &p);
    assert_eq!(doc.history.len(), steps + 1, "one stroke is one undo step");
    for (i, &x) in xs.iter().enumerate() {
        let want = if i == 1 || i == 2 { BLUE } else { RED };
        assert_eq!(px(&doc, "flat", x, 120), want, "strand {i}");
    }
}

#[test]
fn keeps_lines_that_are_on_the_same_layer() {
    for (layer, mode) in [
        ("flat", FillReferMode::ReferAll),
        ("flat", FillReferMode::ReferActive),
    ] {
        let mut doc = make_doc(240, 240);
        draw(&mut doc, layer, &ring(120.0, 120.0, 80.0), 5.0, BLACK);
        draw(&mut doc, layer, &[[90.0, 90.0], [150.0, 100.0]], 2.0, BLACK);
        let ink = |doc: &Document| {
            read(doc, layer)
                .chunks_exact(4)
                .filter(|p| p[3] > 250 && p[0] < 20)
                .count()
        };
        let before = ink(&doc);
        let mut p = params(&[[100.0, 130.0], [140.0, 130.0]], 6.0, RED);
        p.refer_mode = mode;
        fill(&mut doc, &p);
        assert_eq!(px(&doc, layer, 120, 150), RED);
        assert!(ink(&doc) >= before, "{} < {before}", ink(&doc));
        assert_eq!(px(&doc, layer, 20, 20)[3], 0);
        // And once more over the paint
        p.color = "#3060e0".into();
        fill(&mut doc, &p);
        assert_eq!(px(&doc, layer, 120, 150), BLUE);
        assert!(ink(&doc) >= before);
    }
}

#[test]
fn a_gap_in_the_outline_does_not_leak() {
    let mut doc = make_doc(240, 240);
    let pts = ring(120.0, 120.0, 80.0);
    // 7 px between two points of the ring, minus the round line ends
    draw(&mut doc, "line", &pts[1..], 2.0, BLACK);
    let p = params(&[[100.0, 120.0], [140.0, 120.0]], 6.0, RED);
    fill(&mut doc, &p);
    assert_eq!(holes(&doc, (120.0, 120.0, 74.0), RED, false), 0);
    assert!(spill(&doc, "flat", (120.0, 120.0, 83.0)) < 20);
}

#[test]
fn background_fills_only_when_the_stroke_really_goes_there() {
    let mut doc = make_doc(700, 700);
    draw(&mut doc, "line", &ring(350.0, 350.0, 40.0), 4.0, BLACK);
    // The brush is wide enough to stick out of the circle on every side
    let p = params(&[[340.0, 350.0], [360.0, 350.0]], 60.0, RED);
    fill(&mut doc, &p);
    assert_eq!(px(&doc, "flat", 350, 350), RED);
    assert_eq!(spill(&doc, "flat", (350.0, 350.0, 42.0)), 0);

    let p = params(&[[250.0, 350.0], [260.0, 350.0]], 6.0, BLUE);
    fill(&mut doc, &p);
    assert_eq!(px(&doc, "flat", 350, 350), RED);
    for (x, y) in [(0, 0), (699, 699), (699, 0), (300, 350)] {
        assert_eq!(px(&doc, "flat", x, y), BLUE);
    }
}

#[test]
fn crossing_only_a_line_changes_nothing() {
    let mut doc = make_doc(240, 240);
    draw(
        &mut doc,
        "line",
        &[[20.0, 120.0], [220.0, 120.0]],
        9.0,
        BLACK,
    );
    let p = params(&[[60.0, 120.0], [180.0, 120.0]], 1.0, RED);
    assert!(!fill(&mut doc, &p).modified);
}

/// Loose hatching right across a strand: what is behind it is still the same strand.
#[test]
fn a_band_of_loose_hatching_does_not_cut_a_strand() {
    // Lines of different weight: strips between the thin ones run into each other
    for width in [0.8, 1.2, 1.6, 2.0] {
        for pitch in [5.0, 7.0, 9.0] {
            let mut doc = make_doc(240, 240);
            let frame = [
                [80.0, 30.0],
                [140.0, 30.0],
                [140.0, 210.0],
                [80.0, 210.0],
                [80.0, 30.0],
            ];
            draw(&mut doc, "line", &frame, 4.0, BLACK);
            for i in 0..(60.0 / pitch) as i32 {
                let x = 72.0 + i as f32 * pitch;
                draw(
                    &mut doc,
                    "line",
                    &[[x, 110.0], [x + 14.0, 140.0]],
                    width,
                    BLACK,
                );
            }
            let p = params(&[[100.0, 60.0], [120.0, 60.0]], 5.0, RED);
            fill(&mut doc, &p);
            for y in (36..204).step_by(3) {
                for x in (86..134).step_by(3) {
                    if px(&doc, "line", x, y)[3] < 200 {
                        let at = format!("width {width} pitch {pitch} at {x} {y}");
                        assert_eq!(px(&doc, "flat", x, y), RED, "{at}");
                    }
                }
            }
            assert_eq!(px(&doc, "flat", 60, 125)[3], 0);
            assert_eq!(px(&doc, "flat", 160, 125)[3], 0);
        }
    }
}

/// A narrow strand leaves room for only a couple of strips between the lines.
#[test]
fn slanted_hatching_does_not_cut_a_narrow_strand() {
    let mut doc = make_doc(240, 240);
    let frame = [
        [100.0, 30.0],
        [140.0, 30.0],
        [140.0, 210.0],
        [100.0, 210.0],
        [100.0, 30.0],
    ];
    draw(&mut doc, "line", &frame, 4.0, BLACK);
    for i in 0..10 {
        let x = 86.0 + i as f32 * 5.0;
        draw(
            &mut doc,
            "line",
            &[[x, 110.0], [x + 14.0, 140.0]],
            1.2,
            BLACK,
        );
    }
    let p = params(&[[112.0, 60.0], [128.0, 60.0]], 5.0, RED);
    fill(&mut doc, &p);
    for y in [40, 80, 105, 150, 180, 200] {
        assert_eq!(px(&doc, "flat", 120, y), RED, "{y}");
    }
    assert_eq!(px(&doc, "flat", 80, 125)[3], 0);
}

/// Two strands that get narrow at both ends, the line between them stops short of the tips.
#[test]
fn strands_that_meet_at_both_tips_stay_apart() {
    let mut doc = make_doc(240, 240);
    let side = |bulge: f32, from: f32, to: f32| -> Vec<[f32; 2]> {
        (0..=40)
            .map(|k| from + (to - from) * k as f32 / 40.0)
            .map(|t| {
                [
                    120.0 + bulge * (std::f32::consts::PI * t).sin().powi(2),
                    20.0 + 200.0 * t,
                ]
            })
            .collect()
    };
    draw(&mut doc, "line", &side(-45.0, 0.0, 1.0), 3.0, BLACK);
    draw(&mut doc, "line", &side(45.0, 0.0, 1.0), 3.0, BLACK);
    draw(&mut doc, "line", &side(0.0, 0.12, 0.88), 3.0, BLACK);
    let p = params(&[[95.0, 110.0], [95.0, 130.0]], 4.0, RED);
    fill(&mut doc, &p);
    assert_eq!(px(&doc, "flat", 95, 120), RED);
    assert_eq!(px(&doc, "flat", 145, 120)[3], 0);
    assert_eq!(px(&doc, "flat", 40, 120)[3], 0);
}

/// Flats on a Multiply layer above the lineart go under its lines without a pale rim.
#[test]
fn multiply_layer_above_the_lines_has_no_holes() {
    let mut doc = make_doc(240, 240);
    doc.add_layer(
        LayerNodeMeta::new_raster("top", "Top"),
        Some(0),
        false,
        false,
    );
    doc.layer_mut("top").unwrap().meta.blend_mode = BlendMode::Multiply;
    draw(&mut doc, "line", &ring(120.0, 120.0, 80.0), 4.0, BLACK);
    for i in 0..10 {
        let x = 75.0 + i as f32 * 10.0;
        draw(
            &mut doc,
            "line",
            &[[x, 90.0], [x + 12.0, 150.0]],
            1.2,
            BLACK,
        );
    }
    let mut p = params(&[[110.0, 60.0], [130.0, 60.0]], 5.0, RED);
    p.layer_id = Some("top".into());
    fill(&mut doc, &p);
    for y in (60..180).step_by(2) {
        for x in (75..165).step_by(2) {
            if (x as f32 - 120.0).hypot(y as f32 - 120.0) < 74.0 {
                assert_eq!(px(&doc, "top", x, y), RED, "{x} {y}");
            }
        }
    }
}

/// A strip about as wide as the gap setting, wider in places: no holes at its widest spots.
#[test]
fn a_strip_of_uneven_width_has_no_holes() {
    let mut doc = make_doc(400, 240);
    let side = |base: f32, bulge: f32| -> Vec<[f32; 2]> {
        (0..=80)
            .map(|k| k as f32 * 5.0)
            .map(|x| [x, base + x * 0.2 + bulge * (x / 40.0).sin()])
            .collect()
    };
    draw(&mut doc, "line", &side(60.0, -1.5), 2.0, BLACK);
    draw(&mut doc, "line", &side(72.0, 1.5), 2.0, BLACK);
    let p = params(&[[60.0, 78.0], [90.0, 84.0]], 2.0, RED);
    fill(&mut doc, &p);
    for x in 20..380 {
        let y = (66.0 + x as f32 * 0.2) as i32;
        assert_eq!(px(&doc, "flat", x, y), RED, "{x}");
        assert_eq!(px(&doc, "flat", x, y - 14)[3], 0, "{x}");
        assert_eq!(px(&doc, "flat", x, y + 14)[3], 0, "{x}");
    }
}

/// The hand slips over the outline by a few px: nothing appears outside.
#[test]
fn slipping_over_the_outline_paints_nothing_outside() {
    let mut doc = make_doc(400, 240);
    let line = [[0.0, 40.0], [400.0, 110.0]];
    draw(&mut doc, "line", &line, 3.0, BLACK);
    draw(
        &mut doc,
        "line",
        &[[0.0, 200.0], [400.0, 200.0]],
        3.0,
        BLACK,
    );
    // Along the line, 3 px above it
    let p = params(&[[100.0, 53.0], [300.0, 88.0]], 1.5, RED);
    fill(&mut doc, &p);
    let painted = read(&doc, "flat")
        .chunks_exact(4)
        .filter(|p| p[3] > 0)
        .count();
    let whole = (0..400)
        .map(|x| (38.0 + x as f32 * 0.175) as usize)
        .sum::<usize>();
    // Either the area above as a whole or nothing, never a band along the line
    assert!(
        painted == 0 || painted > whole * 9 / 10,
        "{painted} of {whole}"
    );
}

/// A cell between hatching lines joins the fill, unless it already has a color of its own.
#[test]
fn details_painted_before_keep_their_color() {
    let cell = [
        [110.0, 110.0],
        [116.0, 110.0],
        [116.0, 130.0],
        [110.0, 130.0],
        [110.0, 110.0],
    ];
    for painted in [false, true] {
        let mut doc = make_doc(240, 240);
        draw(&mut doc, "line", &ring(120.0, 120.0, 80.0), 5.0, BLACK);
        draw(&mut doc, "line", &cell, 1.2, BLACK);
        if painted {
            let p = params(&[[113.0, 118.0], [113.0, 122.0]], 1.0, BLUE);
            fill(&mut doc, &p);
            assert_eq!(px(&doc, "flat", 113, 120), BLUE);
            assert_eq!(px(&doc, "flat", 150, 120)[3], 0);
        }
        // Fill around it, then recolor
        for color in [RED, [0x20, 0xb0, 0x50, 255]] {
            let p = params(&[[150.0, 80.0], [160.0, 120.0]], 5.0, color);
            fill(&mut doc, &p);
            assert_eq!(px(&doc, "flat", 150, 120), color);
            assert_eq!(
                px(&doc, "flat", 113, 120),
                if painted { BLUE } else { color }
            );
        }
    }
}

/// A sliver between a thick outline and a line inside the figure stays with the figure, even when
/// a speck in the outline touches both the background and the sliver.
#[test]
fn a_speck_in_the_outline_lets_no_background_in() {
    for half_break in [3.4f32, 3.7, 4.0, 4.3, 4.6] {
        let mut doc = make_doc(300, 300);
        // Thick ring with a tiny break on the left, thin lines on both sides of the break
        let arc: Vec<[f32; 2]> = (0..=120)
            .map(|k| 180.0 + half_break + k as f32 / 120.0 * (360.0 - half_break * 2.0))
            .map(|a| a.to_radians())
            .map(|a| [150.0 + 90.0 * a.cos(), 150.0 + 90.0 * a.sin()])
            .collect();
        draw(&mut doc, "line", &arc, 10.0, BLACK);
        for x in [57.0, 63.0] {
            draw(&mut doc, "line", &[[x, 142.0], [x, 158.0]], 2.0, BLACK);
        }
        let inner = [
            [66.0, 108.0],
            [73.0, 130.0],
            [74.0, 150.0],
            [73.0, 170.0],
            [66.0, 192.0],
        ];
        draw(&mut doc, "line", &inner, 6.0, BLACK);
        let p = params(&[[20.0, 20.0], [280.0, 20.0]], 8.0, RED);
        fill(&mut doc, &p);
        assert_eq!(px(&doc, "flat", 20, 250), RED);
        assert_eq!(px(&doc, "flat", 150, 150)[3], 0);
        for y in [146, 150, 154] {
            assert_eq!(px(&doc, "flat", 68, y)[3], 0, "{half_break} {y}");
        }
    }
}

/// Rectangle outline whose right side fades to a barely visible line.
fn draw_faded_frame(doc: &mut Document) {
    let frame = [[160.0, 60.0], [60.0, 60.0], [60.0, 180.0], [160.0, 180.0]];
    draw(doc, "line", &frame, 3.0, BLACK);
    draw(doc, "line", &[[160.0, 60.0], [170.0, 90.0]], 2.0, BLACK);
    draw(
        doc,
        "line",
        &[[170.0, 90.0], [170.0, 150.0]],
        1.0,
        [0, 0, 0, 26],
    );
    draw(doc, "line", &[[170.0, 150.0], [160.0, 180.0]], 2.0, BLACK);
}

/// Pen pressure fades an outline to 10% on a long stretch: it still holds the fill.
#[test]
fn a_faded_outline_does_not_leak() {
    let mut doc = make_doc(240, 240);
    draw_faded_frame(&mut doc);
    let p = params(&[[100.0, 100.0], [120.0, 140.0]], 5.0, RED);
    fill(&mut doc, &p);
    assert_eq!(px(&doc, "flat", 110, 120), RED);
    assert_eq!(px(&doc, "flat", 164, 120), RED);
    for (x, y) in [(178, 120), (210, 120), (20, 20)] {
        assert_eq!(px(&doc, "flat", x, y)[3], 0, "{x} {y}");
    }
}

/// Faint ends of lines on a layer above are painted under, without specks.
#[test]
fn faint_lines_leave_no_specks() {
    let mut doc = make_doc(240, 240);
    draw(&mut doc, "line", &ring(120.0, 120.0, 80.0), 4.0, BLACK);
    for i in 0..10 {
        let (x, a) = (75.0 + i as f32 * 10.0, 10 + i as u8 * 12);
        draw(
            &mut doc,
            "line",
            &[[x, 90.0], [x + 12.0, 150.0]],
            1.0,
            [0, 0, 0, a],
        );
    }
    let p = params(&[[110.0, 70.0], [130.0, 70.0]], 5.0, RED);
    fill(&mut doc, &p);
    assert_eq!(holes(&doc, (120.0, 120.0, 74.0), RED, false), 0);
}

/// A line at a low slope across the drawing: the fill reaches it, also next to the background.
#[test]
fn no_band_along_a_slanted_line() {
    let mut doc = make_doc(400, 240);
    draw(&mut doc, "line", &[[0.0, 40.0], [400.0, 215.0]], 1.2, BLACK);
    let p = params(&[[300.0, 40.0], [360.0, 60.0]], 5.0, RED);
    fill(&mut doc, &p);
    for x in (4..396).step_by(4) {
        let y = 40.0 + x as f32 * 175.0 / 400.0;
        assert_eq!(px(&doc, "flat", x, y as i32 - 3), RED, "{x}");
        assert_eq!(px(&doc, "flat", x, y as i32 + 4)[3], 0, "{x}");
    }
}

/// Equal line weight everywhere: narrow neighbors are strands, not hatching.
#[test]
fn narrow_strands_next_to_the_stroke_stay_empty() {
    let mut doc = make_doc(240, 240);
    let xs = draw_strands(&mut doc, "line", 11.0);
    let p = params(
        &[[xs[1] as f32 - 1.0, 110.0], [xs[1] as f32 + 1.0, 130.0]],
        1.0,
        RED,
    );
    fill(&mut doc, &p);
    for (i, &x) in xs.iter().enumerate() {
        assert_eq!(px(&doc, "flat", x, 120)[3] > 0, i == 1, "strand {i}");
    }
}

/// Holes left by a sloppy fill disappear, shapes without an outline keep their borders.
#[test]
fn missed_spots_are_closed_and_lineless_shapes_stay_separate() {
    let mut doc = make_doc(240, 240);
    draw(
        &mut doc,
        "flat",
        &[[60.0, 120.0], [180.0, 120.0]],
        80.0,
        RED,
    );
    draw(
        &mut doc,
        "flat",
        &[[100.0, 120.0], [100.5, 120.0]],
        24.0,
        BLUE,
    );
    let mut buf = read(&doc, "flat");
    for (x, y) in [(150, 100), (151, 100), (160, 130)] {
        buf[(y * 240 + x) * 4..][..4].fill(0);
    }
    write(&mut doc, "flat", &buf);
    let mut p = params(
        &[[140.0, 140.0], [170.0, 140.0]],
        4.0,
        [0x20, 0xb0, 0x50, 255],
    );
    p.refer_mode = FillReferMode::ReferAll;
    fill(&mut doc, &p);
    for (x, y) in [(150, 100), (151, 100), (160, 130), (170, 120), (60, 120)] {
        assert_eq!(px(&doc, "flat", x, y), [0x20, 0xb0, 0x50, 255], "{x} {y}");
    }
    assert_eq!(px(&doc, "flat", 100, 120), BLUE);
    assert_eq!(px(&doc, "flat", 120, 20)[3], 0);
}

#[test]
fn the_preview_shows_what_gets_filled() {
    let mut doc = make_doc(300, 200);
    draw(&mut doc, "line", &ring(80.0, 100.0, 60.0), 3.0, BLACK);
    draw(&mut doc, "line", &ring(220.0, 100.0, 60.0), 3.0, BLACK);
    let mut cache = EasyFillCache::default();
    let p = params(&[[70.0, 100.0], [90.0, 100.0]], 4.0, RED);
    let shown = preview(&doc, &p, &mut cache, (false, 0));
    assert!(!shown.partial);
    easy_fill_document(&mut doc, &p, &mut cache, None).unwrap();
    let r = shown.rect;
    assert_eq!((r.width, r.height), (shown.width, shown.height));
    let flat = read(&doc, "flat");
    for y in 0..200 {
        for x in 0..300 {
            let inside = x >= r.x && y >= r.y && x < r.right() && y < r.bottom();
            let m = if inside {
                shown.mask[((y - r.y) * r.width as i32 + x - r.x) as usize]
            } else {
                0
            };
            assert_eq!(m > 0, flat[(y * 300 + x) as usize * 4 + 3] > 0, "{x},{y}");
        }
    }
    // The contour is only on the edge
    assert_eq!(shown.mask[(60 * r.width + 60) as usize], 254);
    assert!(shown.mask.contains(&255));
}

#[test]
fn the_preview_follows_the_stroke_and_the_drawing() {
    let mut doc = make_doc(300, 200);
    draw(&mut doc, "line", &ring(80.0, 100.0, 60.0), 3.0, BLACK);
    draw(&mut doc, "line", &ring(220.0, 100.0, 60.0), 3.0, BLACK);
    let mut cache = EasyFillCache::default();
    let start = params(&[[70.0, 100.0]], 4.0, RED);
    let first = preview(&doc, &start, &mut cache, (false, 0));
    // Still the same area: nothing new to send
    let more = params(&[[70.0, 100.0], [90.0, 100.0]], 4.0, RED);
    let same = preview(&doc, &more, &mut cache, (false, first.serial));
    assert_eq!((same.serial, same.mask.len()), (first.serial, 0));
    // The brush reaches the next one
    let both = params(&[[70.0, 100.0], [220.0, 100.0]], 4.0, RED);
    let second = preview(&doc, &both, &mut cache, (false, first.serial));
    assert!(second.serial != first.serial && second.rect.width > first.rect.width);
    // A line drawn in between counts right away
    draw(&mut doc, "line", &[[80.0, 40.0], [80.0, 160.0]], 3.0, BLACK);
    let halved = preview(&doc, &start, &mut cache, (false, 0));
    assert!(halved.rect.width < first.rect.width * 2 / 3);
    // Crossing only a line fills nothing
    let line = params(&[[80.0, 100.0]], 0.5, RED);
    assert_eq!(preview(&doc, &line, &mut cache, (false, 0)).serial, 0);
}

#[test]
fn a_large_area_is_shown_in_parts() {
    let mut doc = make_doc(4000, 1200);
    let mut cache = EasyFillCache::default();
    let p = params(&[[600.0, 600.0]], 4.0, RED);
    let near = preview(&doc, &p, &mut cache, (false, 0));
    assert!(near.partial && near.rect.width < 1000);
    let all = preview(&doc, &p, &mut cache, (true, near.serial));
    let all = if all.partial {
        preview(&doc, &p, &mut cache, (true, all.serial))
    } else {
        all
    };
    assert!(!all.partial);
    assert_eq!(all.rect, RectI32::new(0, 0, 4000, 1200));
    let out = easy_fill_document(&mut doc, &p, &mut cache, None).unwrap();
    assert_eq!(out.filled_pixels, 4000 * 1200);
}

/// `cargo test -p ink-engine --lib easy_fill_timing -- --ignored --nocapture`
#[test]
#[ignore = "prints timings"]
fn easy_fill_timing() {
    let mut doc = make_doc(4096, 4096);
    let mut buf = read(&doc, "line");
    for y in 0..4096usize {
        for x in 0..4096usize {
            if x % 64 < 4 && (1000..3000).contains(&x) && (1000..3000).contains(&y)
                || (y == 1000 || y == 2999) && (1000..3000).contains(&x)
            {
                buf[(y * 4096 + x) * 4 + 3] = 255;
            }
        }
    }
    write(&mut doc, "line", &buf);
    for (name, trail) in [
        ("strands", [[1500.0, 2000.0], [1900.0, 2000.0]]),
        ("background", [[500.0, 500.0], [600.0, 500.0]]),
    ] {
        let p = params(&trail, 12.0, RED);
        let mut cache = EasyFillCache::default();
        let mut copy = doc.clone_cow_snapshot_for_tool();
        let t = std::time::Instant::now();
        let r = easy_fill_document(&mut copy, &p, &mut cache, None).unwrap();
        println!("{name}: {:?}, {} px", t.elapsed(), r.filled_pixels);
        cache.clear();
        let (mut grow, mut serial) = (false, 0);
        loop {
            let t = std::time::Instant::now();
            let shown = preview(&doc, &p, &mut cache, (grow, serial));
            println!(
                "{name}: preview {:?}, partial: {}",
                t.elapsed(),
                shown.partial
            );
            (grow, serial) = (shown.partial, shown.serial);
            if !grow {
                break;
            }
        }
        let t = std::time::Instant::now();
        preview(&doc, &p, &mut cache, (false, serial));
        println!("{name}: preview of the same areas {:?}", t.elapsed());
        let t = std::time::Instant::now();
        easy_fill_document(&mut doc, &p, &mut cache, None).unwrap();
        println!("{name}: release {:?}", t.elapsed());
    }
}
