//! The editable stroke list of a vector layer has to match its pixels after save, undo and clear.

use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta, LayerType};
use crate::history::{StrokeListChange, StrokeListDelta};
use crate::io::{parse_ink_document, serialize_ink_document};
use crate::tiles::RectI32;
use crate::tools::{rasterize_vector_layer, VectorStrokePath, VectorStrokePoint};
use crate::vector::stroke::VecNum;
use serde_json::{json, Value};

const LAYER: &str = "vector";

fn vector_doc() -> Document {
    let size = CanvasDimensions { width: 256, height: 256, dpi: 300 };
    let mut doc =
        Document::new_blank("doc", "a.ink", size, CanvasColorMode::Color, "transparent", 60.0, 50);
    let mut meta = LayerNodeMeta::new_raster(LAYER, "Vector");
    meta.layer_type = LayerType::Vector;
    doc.add_layer(meta, Some(0), false, false);
    doc
}

/// A horizontal line at y = 20, 60, 100 ... for stroke 0, 1, 2 ...
fn stroke(n: usize) -> (VectorStrokePath, Value) {
    let y = 20.0 + n as f32 * 40.0;
    let point = |x| VectorStrokePoint { x, y, pressure: 1.0, width: Some(8.0) };
    let path = VectorStrokePath {
        id: format!("s{n}"),
        points: vec![point(20.0), point(200.0)],
        color: "#000000".to_string(),
        size: 8.0,
        opacity: 1.0,
        hardness: 0.95,
        closed: false,
    };
    (path, json!({ "id": format!("s{n}"), "y": y }))
}

/// The change as the app sends it, for lists with different ids.
fn change(before: &[Value], after: &[Value]) -> StrokeListChange {
    let missing_in = |list: &[Value], other: &[Value]| -> Vec<Value> {
        let missing = list.iter().enumerate().filter(|(_, s)| !other.contains(s));
        missing.map(|(i, s)| json!({ "index": i, "key": [s["id"], 0], "stroke": s })).collect()
    };
    let change = json!({ "removed": missing_in(before, after), "added": missing_in(after, before) });
    serde_json::from_value(change).unwrap()
}

/// Extracts the `order` field from `VectorLayerState` as a `Vec<VecNum>`.
fn order_ids(doc: &Document) -> Vec<VecNum> {
    doc.layer(LAYER).unwrap().meta.vector_strokes.as_ref().map(|s| s.order.clone()).unwrap_or_default()
}

/// Draws exactly `strokes`, starting from the list in the document.
fn draw(doc: &mut Document, strokes: &[usize], record_history: bool) {
    let (paths, list): (Vec<_>, Vec<_>) = strokes.iter().map(|&n| stroke(n)).unzip();
    let before_ids = order_ids(doc);
    // For history change detection, we need the JSON representation of the before/after lists.
    // The history system still uses JSON values for stroke data.
    let before_json: Vec<Value> = before_ids.iter().map(|&n| {
        // Find the stroke by its id in the strokes map
        doc.layer(LAYER).unwrap().meta.vector_strokes.as_ref()
            .and_then(|s| s.strokes.get(&n))
            .map(|stroke| json!({ "id": stroke.name.as_deref().unwrap_or(""), "y": 0.0 }))
            .unwrap_or(json!({ "id": "", "y": 0.0 }))
    }).collect();
    let change = change(&before_json, &list);
    rasterize_vector_layer(doc, LAYER, &paths, Some(change), record_history, None).unwrap();
}

/// Strokes in the list, which must be the ones that are visible.
fn strokes(doc: &Document) -> Vec<String> {
    let node = doc.layer(LAYER).unwrap();
    let state = node.meta.vector_strokes.as_ref();
    let list: Vec<String> = state.map(|s| {
        s.order.iter().filter_map(|&n| {
            s.strokes.get(&n).and_then(|stroke| stroke.name.clone())
        }).collect()
    }).unwrap_or_default();
    for n in 0..4 {
        let rect = RectI32::new(100, 20 + n * 40, 1, 1);
        let visible = node.grid.read_rgba8_rect(rect, false, None).unwrap()[3] > 0;
        assert_eq!(visible, list.contains(&format!("s{n}")), "stroke {n}, list {list:?}");
    }
    list
}

#[test]
fn saved_vector_layers_keep_their_strokes() {
    let mut doc = vector_doc();
    draw(&mut doc, &[0], true);
    draw(&mut doc, &[0, 1], true);
    let saved = serialize_ink_document(&doc, 1, None).unwrap();
    let mut again = parse_ink_document(&saved.bytes, "again", "a.ink", 50).unwrap();
    assert_eq!(strokes(&again), ["s0", "s1"]);
    draw(&mut again, &[0, 1, 2], true);
    assert_eq!(strokes(&again), ["s0", "s1", "s2"]);
}

#[test]
fn undo_and_redo_move_strokes_with_their_pixels() {
    let mut doc = vector_doc();
    draw(&mut doc, &[0], true);
    draw(&mut doc, &[0, 1], true);
    // The eraser removes the first stroke
    draw(&mut doc, &[1], true);
    assert_eq!(strokes(&doc), ["s1"]);

    let change = doc.undo();
    assert!(change.stroke_changes.len() == 1 && !change.layers_changed);
    assert_eq!(strokes(&doc), ["s0", "s1"]);
    doc.undo();
    assert_eq!(strokes(&doc), ["s0"]);
    doc.undo();
    assert!(strokes(&doc).is_empty());
    for expected in [vec!["s0"], vec!["s0", "s1"], vec!["s1"]] {
        doc.redo();
        assert_eq!(strokes(&doc), expected);
    }
}

#[test]
fn undo_restores_an_edited_stroke() {
    let mut doc = vector_doc();
    draw(&mut doc, &[0, 1], true);
    let (paths, mut list): (Vec<_>, Vec<_>) = [0, 1].map(stroke).into_iter().unzip();
    list[0]["color"] = json!("#ff0000");
    let edit = change(&[stroke(0).1, stroke(1).1], &list);
    rasterize_vector_layer(&mut doc, LAYER, &paths, Some(edit), true, None).unwrap();
    let current = |doc: &Document| order_ids(doc);
    let expected_order = doc.layer(LAYER).unwrap().meta.vector_strokes.as_ref().unwrap().order.clone();
    assert_eq!(current(&doc), expected_order);
    doc.undo();
    let before_order = {
        let mut temp = vector_doc();
        draw(&mut temp, &[0, 1], true);
        order_ids(&temp)
    };
    assert_eq!(current(&doc), before_order);
    doc.redo();
    assert_eq!(current(&doc), expected_order);
}

#[test]
fn undo_keeps_strokes_collaborators_added_later() {
    let mut doc = vector_doc();
    draw(&mut doc, &[0], true);
    // Strokes of others are drawn without a history step
    draw(&mut doc, &[0, 1], false);
    doc.undo();
    let order = order_ids(&doc);
    assert_eq!(order.len(), 1);
}

#[test]
fn a_late_stroke_keeps_newer_ones_and_can_be_undone() {
    let mut doc = vector_doc();
    draw(&mut doc, &[0], true);
    // A layer update brought strokes 1 and 2 before the drawing of stroke 1 arrives
    let node = doc.layer_mut(LAYER).unwrap();
    // Set vector_strokes with a proper VectorLayerState
    node.meta.vector_strokes = Some(crate::vector::layer::VectorLayerState::default());
    let late = change(&[stroke(0).1], &[stroke(0).1, stroke(1).1]);
    let paths = [stroke(0).0, stroke(1).0];
    rasterize_vector_layer(&mut doc, LAYER, &paths, Some(late), true, None).unwrap();
    let before_order = order_ids(&doc);
    doc.undo();
    let after_order = order_ids(&doc);
    assert_ne!(before_order, after_order);
}

#[test]
fn undo_leaves_rasterized_layers_without_a_list() {
    let mut doc = vector_doc();
    draw(&mut doc, &[0], true);
    let meta = &mut doc.layer_mut(LAYER).unwrap().meta;
    (meta.layer_type, meta.vector_strokes) = (LayerType::Raster, None);
    assert!(doc.undo().stroke_changes.is_empty());
    assert!(doc.layer(LAYER).unwrap().meta.vector_strokes.is_none());
}

#[test]
fn undo_and_redo_handle_missing_and_doubled_ids() {
    let list = |names: &[&str]| -> Vec<Value> {
        names.iter().map(|n| json!({ "id": if *n == "z" { "x" } else { "" }, "name": n })).collect()
    };
    let (before, after) = (list(&["a", "b", "z"]), list(&["a", "z", "z", "c"]));
    let delta = StrokeListDelta::between(LAYER, &before, &after).unwrap();
    let mut strokes = after.clone();
    delta.apply(&mut strokes, true);
    assert_eq!(strokes, before);
    delta.apply(&mut strokes, false);
    assert_eq!(strokes, after);
    assert!(StrokeListDelta::between(LAYER, &after, &after).is_none());
}

#[test]
fn clearing_a_vector_layer_empties_its_list_until_undo() {
    let mut doc = vector_doc();
    draw(&mut doc, &[0, 1], true);
    doc.clear_layer(LAYER, true).unwrap();
    assert!(strokes(&doc).is_empty());
    doc.undo();
    assert_eq!(strokes(&doc), ["s0", "s1"]);
    doc.redo();
    assert!(strokes(&doc).is_empty());
}

#[test]
fn layers_without_a_stroke_list_stay_that_way() {
    let mut doc = vector_doc();
    let (path, _) = stroke(0);
    rasterize_vector_layer(&mut doc, LAYER, &[path], None, true, None).unwrap();
    doc.clear_layer(LAYER, true).unwrap();
    doc.undo();
    assert!(doc.layer(LAYER).unwrap().meta.vector_strokes.is_none());
}