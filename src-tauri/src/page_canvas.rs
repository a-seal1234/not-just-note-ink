//! Puts whole page documents on another canvas: a new paper size, a spread made of two pages, and
//! a spread cut back into its pages. Works on closed documents and one tile at a time, so a page
//! never has to fit into memory as one picture.

use ink_engine::{
    document::Point2D,
    tiles::{parse_hex_rgba8, RectI32, SparseLayerGrid, TileCoord, TileFormat, TILE_SIZE_I32},
    BlendMode, CanvasDimensions, Document, LayerNode, LayerNodeMeta, LayerType,
};
use rayon::prelude::*;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const LEFT_FOLDER: &str = "spread-left-";
const RIGHT_FOLDER: &str = "spread-right-";
/// The empty layer above both pages, for drawing across the fold.
const SPREAD_LAYER: &str = "spread-layer-";

/// Where the content of a page goes: `clip` is cut out, moved by the offset, and everything else
/// is dropped.
#[derive(Clone, Copy)]
pub struct Placement {
    pub clip: RectI32,
    pub dx: i32,
    pub dy: i32,
    pub width: u32,
    pub height: u32,
}

/// The parts of `rect`, cut along the tile grid.
fn tile_areas(rect: RectI32) -> impl Iterator<Item = RectI32> {
    let size = TILE_SIZE_I32;
    let steps = move |from: i32, to: i32| (from.div_euclid(size) * size..to).step_by(size as usize);
    let xs = steps(rect.x, rect.right());
    steps(rect.y, rect.bottom()).flat_map(move |y| {
        xs.clone().map(move |x| RectI32::new(x, y, size as u32, size as u32).intersect(rect))
    })
}

fn place_grid(
    grid: &mut SparseLayerGrid,
    to: &Placement,
    background: Option<[u8; 4]>,
) -> Result<(), String> {
    let source = grid.clone_cow();
    let target = RectI32::new(to.clip.x + to.dx, to.clip.y + to.dy, to.clip.width, to.clip.height)
        .intersect(RectI32::new(0, 0, to.width, to.height));
    let has_any = |map: &HashMap<TileCoord, _>, rect| {
        source.tile_coords_for_rect(rect).iter().any(|c| map.contains_key(c))
    };

    grid.clear_raster();
    grid.mask_tiles.clear();
    if let Some(color) = background {
        grid.fill_solid_layer(to.width, to.height, color);
    }
    for area in tile_areas(target) {
        let from = RectI32::new(area.x - to.dx, area.y - to.dy, area.width, area.height);
        if background.is_some() || has_any(&source.tiles, from) {
            grid.write_rgba8_rect(&source.read_rgba8_rect(from, false, None)?, area, 128, None)?;
        }
        if has_any(&source.impasto_tiles, from) {
            grid.write_impasto_f32_rect(&source.read_impasto_f32_rect(from, None)?, area, None)?;
        }
        if source.has_mask && has_any(&source.mask_tiles, from) {
            grid.write_mask8_rect(&source.read_mask8_rect(from, None)?, area, None)?;
        }
    }
    grid.bump_mask_version();
    grid.bump_version();
    Ok(())
}

fn add(value: &mut Value, key: &str, by: i32) {
    if let Some(n) = value.get(key).and_then(Value::as_f64) {
        value[key] = (n + by as f64).into();
    }
}

fn move_point(value: &mut Value, dx: i32, dy: i32) {
    add(value, "x", dx);
    add(value, "y", dy);
}

fn items<'a>(value: &'a mut Value, key: &str) -> impl Iterator<Item = &'a mut Value> {
    value.get_mut(key).and_then(Value::as_array_mut).into_iter().flatten()
}

/// Text, strokes and frames, which are stored apart from the pixels.
fn move_content(meta: &mut LayerNodeMeta, dx: i32, dy: i32) {
    if let Some(text) = &mut meta.text_data {
        move_point(text, dx, dy);
    }
    for frame in meta.comic_frames.iter_mut().flatten() {
        for point in &mut frame.polygon {
            point.x += dx as f64;
            point.y += dy as f64;
        }
    }
    if let Some(ref mut state) = meta.vector_strokes {
        for (_num, stroke_arc) in &mut state.strokes {
            // Convert to JSON for movement operations
            if let Ok(mut val) = serde_json::to_value(stroke_arc.as_ref()) {
                for knot in items(&mut val, "knots") {
                    move_point(knot, dx, dy);
                    for handle in ["handleIn", "handleOut"] {
                        if let Some(handle) = knot.get_mut(handle) {
                            move_point(handle, dx, dy);
                        }
                    }
                }
                if let Some(bounds) = val.get_mut("bounds") {
                    for (key, by) in [("minX", dx), ("maxX", dx), ("minY", dy), ("maxY", dy)] {
                        add(bounds, key, by);
                    }
                }
            }
        }
    }
}

fn move_animation(timeline: &mut Value, dx: i32, dy: i32) {
    if let Some(camera) = timeline.get_mut("camera") {
        items(camera, "keys").for_each(|key| move_point(key, dx, dy));
    }
    for motion in items(timeline, "motions") {
        add(motion, "pivotX", dx);
        add(motion, "pivotY", dy);
    }
    if let Some(parked) = timeline.get_mut("parked") {
        move_animation(parked, dx, dy);
    }
}

fn background_color(node: &LayerNode) -> Option<[u8; 4]> {
    Document::is_background_layer_id(&node.meta.id)
        .then(|| parse_hex_rgba8(node.meta.background_color.as_deref()?))
        .flatten()
}

/// Moves everything in the document. The background layer covers the whole new canvas.
pub fn place(doc: &mut Document, to: &Placement) -> Result<(), String> {
    doc.layers.par_iter_mut().try_for_each(|node| {
        let background = background_color(node).filter(|c| c[3] > 0);
        place_grid(&mut node.grid, to, background)?;
        move_content(&mut node.meta, to.dx, to.dy);
        Ok::<_, String>(())
    })?;
    if let Some(ruler) = &mut doc.perspective_ruler {
        items(ruler, "vps").for_each(|vp| move_point(vp, to.dx, to.dy));
    }
    if let Some(ruler) = &mut doc.straight_ruler {
        move_point(ruler, to.dx, to.dy);
    }
    if let Some(timeline) = &mut doc.animation_timeline {
        move_animation(timeline, to.dx, to.dy);
    }
    doc.dimensions = CanvasDimensions { width: to.width, height: to.height, dpi: doc.dimensions.dpi };
    doc.selection = None;
    Ok(())
}

/// Puts the document on a canvas of another size, with its content in the middle.
pub fn resize_centered(doc: &mut Document, width: u32, height: u32) -> Result<(i32, i32), String> {
    let old = doc.dimensions;
    let dx = (width as i32 - old.width as i32).div_euclid(2);
    let dy = (height as i32 - old.height as i32).div_euclid(2);
    let clip = RectI32::new(0, 0, old.width, old.height);
    place(doc, &Placement { clip, dx, dy, width, height })?;
    Ok((dx, dy))
}

pub fn is_animated(doc: &Document) -> bool {
    fn has_content(timeline: &Value) -> bool {
        let filled = |key: &str| match timeline.get(key) {
            Some(Value::Array(a)) => !a.is_empty(),
            Some(Value::Object(o)) => !o.is_empty(),
            _ => false,
        };
        ["cels", "otherTracks", "audioClips", "camera", "motions", "symbols"].into_iter().any(filled)
            || timeline.get("parked").is_some_and(has_content)
    }
    doc.animation_timeline.as_ref().is_some_and(has_content)
}

/// Gives layers new ids where the other page has the same ones, as duplicated pages do.
fn make_ids_unique(doc: &mut Document, taken: &HashSet<String>) {
    let mut used: HashSet<String> =
        taken.iter().cloned().chain(doc.layers.iter().map(|l| l.meta.id.clone())).collect();
    let mut renamed = HashMap::new();
    for node in &doc.layers {
        let id = &node.meta.id;
        if taken.contains(id) {
            let next = (2..).map(|n| format!("{id}-p{n}")).find(|c| !used.contains(c)).unwrap();
            used.insert(next.clone());
            renamed.insert(id.clone(), next);
        }
    }
    for node in &mut doc.layers {
        let meta = &mut node.meta;
        if let Some(parent) = meta.parent_id.as_ref().and_then(|p| renamed.get(p)) {
            meta.parent_id = Some(parent.clone());
        }
        let Some(id) = renamed.get(&meta.id) else { continue };
        let suffix = id[meta.id.len()..].to_string();
        for frame in meta.comic_frames.iter_mut().flatten() {
            frame.id.push_str(&suffix);
            frame.layer_id = id.clone();
        }
        if let Some(ref mut state) = meta.vector_strokes {
            let new_strokes: std::collections::BTreeMap<_, _> = state.strokes.iter().map(|(k, v)| {
                let mut stroke = (**v).clone();
                stroke.layer_id = id.clone();
                (*k, std::sync::Arc::new(stroke))
            }).collect();
            state.strokes = new_strokes;
        }
        meta.id = id.clone();
    }
}

/// The color of a background that nothing was painted on.
fn clean_background(doc: &Document) -> Option<[u8; 4]> {
    let node = doc.layers.last()?;
    let color = background_color(node)?;
    let meta = &node.meta;
    let is_plain = meta.visible
        && meta.opacity >= 1.0
        && meta.blend_mode == BlendMode::Normal
        && meta.parent_id.is_none()
        && meta.styles.is_none()
        && !node.grid.has_mask
        && meta.tone_enabled != Some(true)
        && meta.layer_color_enabled != Some(true);
    if !is_plain {
        return None;
    }
    if color[3] == 0 {
        return node.grid.tiles.is_empty().then_some(color);
    }
    let canvas = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    tile_areas(canvas)
        .all(|area| {
            node.grid
                .read_rgba8_rect(area, false, None)
                .is_ok_and(|px| px.chunks_exact(4).all(|p| p == color))
        })
        .then_some(color)
}

/// Puts a page into a folder of its own and returns the layers from top to bottom.
fn page_folder(
    mut doc: Document,
    folder_id: String,
    name: String,
    x: u32,
    canvas: (u32, u32),
    shared_background: Option<[u8; 4]>,
) -> Result<Vec<LayerNode>, String> {
    let (w, h) = (doc.dimensions.width, doc.dimensions.height);
    let crosses_fold = |p: &Point2D| if x == 0 { p.x > w as f64 } else { p.x < 0.0 };
    // These would reach over to the other page. A folder with a mask and its own paper keeps the
    // page looking the way it did.
    let is_isolated = doc.layers.iter().any(|l| {
        l.meta.layer_type == LayerType::Adjustment
            || l.meta.comic_frames.iter().flatten().any(|f| f.polygon.iter().any(crosses_fold))
    });
    let color = clean_background(&doc);
    if color.is_some() && (color.is_some_and(|c| c[3] == 0) || (color == shared_background && !is_isolated)) {
        doc.layers.pop();
    }
    // What is left of a background becomes an ordinary layer: the app fills the whole canvas when
    // the color of a background changes.
    for node in &mut doc.layers {
        if Document::is_background_layer_id(&node.meta.id) {
            node.meta.id = format!("paper-{}", node.meta.id);
            node.meta.background_color = None;
        }
    }

    let clip = RectI32::new(0, 0, w, h);
    place(&mut doc, &Placement { clip, dx: x as i32, dy: 0, width: canvas.0, height: canvas.1 })?;

    let mut meta = LayerNodeMeta::new_folder(&folder_id, name);
    if is_isolated {
        meta.has_mask = true;
        meta.mask_enabled = Some(true);
        meta.mask_linked = Some(true);
    }
    let mut folder = LayerNode::new(meta, TileFormat::Color32Bit);
    if is_isolated {
        folder.grid.init_mask(255);
        let other = RectI32::new(if x == 0 { w as i32 } else { 0 }, 0, canvas.0 - w, h);
        for area in tile_areas(other) {
            let hidden = vec![0u8; (area.width * area.height) as usize];
            folder.grid.write_mask8_rect(&hidden, area, None)?;
        }
    }
    for node in &mut doc.layers {
        if node.meta.parent_id.is_none() {
            node.meta.parent_id = Some(folder_id.clone());
        }
    }
    let mut layers = vec![folder];
    layers.append(&mut doc.layers);
    Ok(layers)
}

/// Joins two pages of the same size into one canvas. Each page keeps its layers in a folder, and
/// they share one background.
pub fn combine(
    id: &str,
    left: (Document, String),
    right: (Document, String),
    paper_color: &str,
) -> Result<Document, String> {
    let ((left, left_name), (mut right, right_name)) = (left, right);
    let (size, other) = (left.dimensions, right.dimensions);
    if (size.width, size.height, size.dpi) != (other.width, other.height, other.dpi) {
        return Err("Both pages need the same size and resolution".to_string());
    }
    if left.color_mode != right.color_mode {
        return Err("Both pages need the same color mode".to_string());
    }
    if is_animated(&left) || is_animated(&right) {
        return Err("Pages with an animation cannot be combined".to_string());
    }
    make_ids_unique(&mut right, &left.layers.iter().map(|l| l.meta.id.clone()).collect());

    // An opaque paper color of one page is the color of the spread.
    let background = [&left, &right]
        .into_iter()
        .find_map(|d| clean_background(d).filter(|c| c[3] > 0));
    let background_hex = match background {
        Some([r, g, b, _]) => format!("#{r:02x}{g:02x}{b:02x}"),
        // Two transparent pages stay transparent
        None if [&left, &right].iter().all(|d| clean_background(d).is_some()) => "transparent".into(),
        None => paper_color.to_string(),
    };
    // A transparent page next to a colored one would get its paper.
    let is_mixed = background.is_some()
        && [&left, &right].iter().any(|d| clean_background(d).is_some_and(|c| c[3] == 0));
    let (background_hex, background) =
        if is_mixed { ("transparent".to_string(), None) } else { (background_hex, background) };

    let canvas = (size.width * 2, size.height);
    let mut doc = Document::new_blank(
        id,
        id,
        CanvasDimensions { width: canvas.0, height: canvas.1, dpi: size.dpi },
        left.color_mode,
        &background_hex,
        left.default_tone_frequency,
        1,
    );
    let to_right = size.width as i32;
    doc.work_time_ms = left.work_time_ms.saturating_add(right.work_time_ms);
    doc.canvas_texture = left.canvas_texture.clone().or_else(|| right.canvas_texture.clone());
    doc.perspective_ruler = left.perspective_ruler.clone().or_else(|| {
        let mut ruler = right.perspective_ruler.clone()?;
        items(&mut ruler, "vps").for_each(|vp| move_point(vp, to_right, 0));
        Some(ruler)
    });
    doc.straight_ruler = left.straight_ruler.clone().or_else(|| {
        let mut ruler = right.straight_ruler.clone()?;
        move_point(&mut ruler, to_right, 0);
        Some(ruler)
    });

    let mut pages =
        page_folder(left, format!("{LEFT_FOLDER}{id}"), left_name, 0, canvas, background)?;
    pages.extend(page_folder(
        right,
        format!("{RIGHT_FOLDER}{id}"),
        right_name,
        size.width,
        canvas,
        background,
    )?);
    doc.layers[0].meta.id = format!("{SPREAD_LAYER}{id}");
    doc.active_layer_id = Some(doc.layers[0].meta.id.clone());
    doc.layers.splice(1..1, pages);
    Ok(doc)
}

fn descendants(doc: &Document, folder_id: &str) -> HashSet<String> {
    let mut inside = HashSet::from([folder_id.to_string()]);
    loop {
        let before = inside.len();
        for node in &doc.layers {
            if node.meta.parent_id.as_ref().is_some_and(|p| inside.contains(p)) {
                inside.insert(node.meta.id.clone());
            }
        }
        if inside.len() == before {
            return inside;
        }
    }
}

/// Whether every value of the mask is `value`.
fn is_mask_uniform(node: &LayerNode, size: CanvasDimensions, value: u8) -> bool {
    tile_areas(RectI32::new(0, 0, size.width, size.height)).all(|area| {
        node.grid.read_mask8_rect(area, None).is_ok_and(|mask| mask.iter().all(|&v| v == value))
    })
}

/// Whether anything of a folder can be seen on the canvas.
fn is_folder_visible(doc: &Document, folder: &LayerNode, inside: &HashSet<String>) -> bool {
    if folder.grid.has_mask && is_mask_uniform(folder, doc.dimensions, 0) {
        return false;
    }
    let (w, h) = (doc.dimensions.width as f64, doc.dimensions.height as f64);
    doc.layers.iter().filter(|l| inside.contains(&l.meta.id)).any(|l| {
        let is_on_canvas = |polygon: &[Point2D]| {
            polygon.iter().any(|p| p.x > 0.0)
                && polygon.iter().any(|p| p.x < w)
                && polygon.iter().any(|p| p.y > 0.0)
                && polygon.iter().any(|p| p.y < h)
        };
        !l.grid.tiles.is_empty()
            || l.meta.comic_frames.iter().flatten().any(|f| is_on_canvas(&f.polygon))
    })
}

/// Cuts one page out of a spread. Folders made by [`combine`] are taken apart again when they
/// have not been changed.
pub fn cut_page(doc: &mut Document, is_left: bool) -> Result<(), String> {
    let (width, height) = (doc.dimensions.width / 2, doc.dimensions.height);
    if width == 0 {
        return Err("The spread is too narrow to split".to_string());
    }
    let x = if is_left { 0 } else { (doc.dimensions.width - width) as i32 };
    let clip = RectI32::new(x, 0, width, height);
    place(doc, &Placement { clip, dx: -x, dy: 0, width, height })?;
    // The recording belongs to the spread.
    doc.timelapse = None;

    let (own, other) =
        if is_left { (LEFT_FOLDER, RIGHT_FOLDER) } else { (RIGHT_FOLDER, LEFT_FOLDER) };
    let find = |doc: &Document, prefix: &str| {
        doc.layers.iter().position(|l| l.meta.id.starts_with(prefix))
    };
    if let Some(at) = find(doc, other) {
        let inside = descendants(doc, &doc.layers[at].meta.id);
        if !is_folder_visible(doc, &doc.layers[at], &inside) {
            doc.layers.retain(|l| !inside.contains(&l.meta.id));
        }
    }
    if let Some(at) = find(doc, own) {
        let folder = &doc.layers[at];
        let meta = &folder.meta;
        let is_untouched = meta.layer_type == LayerType::Folder
            && meta.visible
            && meta.opacity >= 1.0
            && meta.blend_mode == BlendMode::PassThrough
            && meta.clipped != Some(true)
            && meta.styles.is_none()
            && (!folder.grid.has_mask || is_mask_uniform(folder, doc.dimensions, 255));
        if is_untouched {
            let folder = doc.layers.remove(at).meta;
            for node in &mut doc.layers {
                if node.meta.parent_id.as_ref() == Some(&folder.id) {
                    node.meta.parent_id = folder.parent_id.clone();
                }
            }
        }
    }
    let drawable = |l: &LayerNode| {
        l.meta.layer_type == LayerType::Raster && background_color(l).is_none()
    };
    if doc.layers.iter().filter(|l| drawable(l)).count() > 1 {
        doc.layers.retain(|l| {
            !(l.meta.id.starts_with(SPREAD_LAYER) && drawable(l) && l.grid.tiles.is_empty())
        });
    }
    if !doc.layers.iter().any(|l| Some(&l.meta.id) == doc.active_layer_id.as_ref()) {
        doc.active_layer_id = doc.layers.first().map(|l| l.meta.id.clone());
    }
    Ok(())
}
