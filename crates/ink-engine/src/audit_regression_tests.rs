//! Pure-CPU regression unit tests covering IPC serde contracts, pixel formats,
//! PNG safety, CoW history/selection atomicity, and collab bounds checks.

use crate::brush::CspBrushCombineMode;
use crate::collab::{
    apply_tile_delta_packet, TILE_CODEC_LZ4, TILE_CODEC_SUBRECT_LZ4, TILE_PACKET_HEADER_BYTES,
};
use crate::document::{
    BlendMode, CanvasColorMode, CanvasDimensions, Document, LayerNode, LayerNodeMeta,
    LayerPropsPatch, LayerType,
};
use crate::history::{HistoryEntry, HistoryItemMeta, HistoryStack};
use crate::io::png_codec::decode_png_rgba8;
use crate::selection::{
    move_selection_to_new_layer, paste_selection, select_rect, SelectionClipboard,
    SelectionCombineMode,
};
use crate::tiles::{RectI32, TileCoord, TileData, TileFormat, TileKind, TILE_SIZE};
use crate::tools::fill::{
    flood_fill_document, pick_color_document_for_layer, FillReferMode, FloodFillParams,
};
use crate::tools::filters::{FilterSpec, TonalSpec};
use crate::tools::liquify::LiquifyStepParams;
use crate::tools::retouch::RetouchStepParams;
use crate::tools::transform::TransformUpdatePayload;
use std::sync::Arc;

#[test]
fn test_ipc_serde_contracts_match_typescript_camel_case_json() {
    // 1. TonalSpec::LevelCorrection & ColorBalance camelCase fields
    let level_json = r#"{
        "kind": "level-correction",
        "inBlack": 12,
        "inWhite": 240,
        "gamma": 1.25,
        "outBlack": 5,
        "outWhite": 250
    }"#;
    let level: TonalSpec = serde_json::from_str(level_json).expect("LevelCorrection serde failed");
    match level {
        TonalSpec::LevelCorrection {
            in_black,
            in_white,
            out_black,
            out_white,
            ..
        } => {
            assert_eq!((in_black, in_white, out_black, out_white), (12, 240, 5, 250));
        }
        other => panic!("Unexpected variant: {other:?}"),
    }

    let cb_json = r#"{
        "kind": "color-balance",
        "shadows": [10, 0, -5],
        "midtones": [0, 5, 0],
        "highlights": [-5, 0, 10],
        "preserveLuminosity": false
    }"#;
    let cb: TonalSpec = serde_json::from_str(cb_json).expect("ColorBalance serde failed");
    match cb {
        TonalSpec::ColorBalance {
            preserve_luminosity,
            ..
        } => assert!(!preserve_luminosity),
        other => panic!("Unexpected variant: {other:?}"),
    }

    // 2. FilterSpec::GaussianBlur
    let blur: FilterSpec =
        serde_json::from_str(r#"{"kind":"gaussian-blur","radius":4.5}"#).expect("GaussianBlur serde");
    assert!(matches!(blur, FilterSpec::GaussianBlur { .. }));

    // 3. LayerPropsPatch double-option parentId (null = unparent to root, omitted = untouched)
    let unparent: LayerPropsPatch =
        serde_json::from_str(r#"{"parentId": null}"#).expect("unparent patch");
    assert_eq!(unparent.parent_id, Some(None));

    let untouched: LayerPropsPatch = serde_json::from_str(r#"{}"#).expect("empty patch");
    assert_eq!(untouched.parent_id, None);

    let reparent: LayerPropsPatch =
        serde_json::from_str(r#"{"parentId": "folder-1"}"#).expect("reparent patch");
    assert_eq!(reparent.parent_id, Some(Some("folder-1".to_string())));

    // 4. CspBrushCombineMode aliases
    let pass_through: CspBrushCombineMode =
        serde_json::from_str(r#""pass-through""#).expect("pass-through alias");
    assert_eq!(pass_through, CspBrushCombineMode::Normal);
    let glow_dodge: CspBrushCombineMode =
        serde_json::from_str(r#""color-dodge-glow""#).expect("color-dodge-glow alias");
    assert_eq!(glow_dodge, CspBrushCombineMode::GlowDodge);

    // 5. LiquifyStepParams, RetouchStepParams, TransformUpdatePayload
    let liq: LiquifyStepParams = serde_json::from_str(
        r#"{"fromX":10.0,"fromY":20.0,"toX":14.0,"toY":25.0,"pressure":0.8,"settings":{"mode":"push","size":40,"strength":0.6,"hardness":0.5}}"#,
    )
    .expect("LiquifyStepParams serde");
    assert_eq!((liq.from_x, liq.to_y), (10.0, 25.0));
    assert_eq!(liq.settings.size, 40.0);

    let ret: RetouchStepParams = serde_json::from_str(
        r#"{"x":15.0,"y":25.0,"pressure":1.0,"cloneSource":[5.0,6.0],"settings":{"mode":"clone","size":30,"strength":80,"hardness":75,"sampleAllLayers":false,"cloneAligned":true}}"#,
    )
    .expect("RetouchStepParams serde");
    assert_eq!(ret.clone_source, Some([5.0, 6.0]));

    let tx: TransformUpdatePayload = serde_json::from_str(
        r#"{"mode":"mesh","mesh":{"cols":2,"rows":2,"points":[{"x":0,"y":0}]}}"#,
    )
    .expect("TransformUpdatePayload serde");
    assert!(tx.mesh.is_some());
}

#[test]
fn test_transparent_ink_flood_fill_erases_pixels_and_respects_alpha_lock() {
    let mut doc = Document::new_blank(
        "doc-fill",
        "Test",
        CanvasDimensions {
            width: 32,
            height: 32,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "#00000000",
        60.0,
        20,
    );
    let layer_id = doc.active_layer_id.clone().unwrap();
    let red_block = vec![255, 0, 0, 255].repeat(32 * 32);
    doc.layer_mut(&layer_id)
        .unwrap()
        .grid
        .write_rgba8_rect(&red_block, RectI32::new(0, 0, 32, 32), 128, None)
        .unwrap();

    // Transparent ink should erase pixels when alpha_locked = false
    let res = flood_fill_document(
        &mut doc,
        &FloodFillParams {
            x: 16,
            y: 16,
            color: "#00000000".to_string(),
            tolerance: 10,
            close_gap: 0,
            area_scale: 0,
            anti_alias: false,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferActive,
            layer_id: Some(layer_id.clone()),
        },
        None,
    )
    .unwrap();
    assert!(res.modified);
    let px = pick_color_document_for_layer(&doc, 16, 16, false, Some(&layer_id), None);
    assert_eq!(px.a, 0);

    // Refill red, enable alpha_locked, and verify transparent ink is blocked
    doc.layer_mut(&layer_id)
        .unwrap()
        .grid
        .write_rgba8_rect(&red_block, RectI32::new(0, 0, 32, 32), 128, None)
        .unwrap();
    doc.layer_mut(&layer_id).unwrap().meta.alpha_locked = Some(true);
    let res_locked = flood_fill_document(
        &mut doc,
        &FloodFillParams {
            x: 16,
            y: 16,
            color: "#00000000".to_string(),
            tolerance: 10,
            close_gap: 0,
            area_scale: 0,
            anti_alias: false,
            opacity: 1.0,
            refer_mode: FillReferMode::ReferActive,
            layer_id: Some(layer_id.clone()),
        },
        None,
    )
    .unwrap();
    assert!(!res_locked.modified);
    let px2 = pick_color_document_for_layer(&doc, 16, 16, false, Some(&layer_id), None);
    assert_eq!(px2.a, 255);
}

#[test]
fn test_eyedropper_grayscale_and_monochrome_no_panic_and_correct_msb_bit_order() {
    let mut doc = Document::new_blank(
        "doc-pick",
        "Pick",
        CanvasDimensions {
            width: 256,
            height: 256,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "#00000000",
        60.0,
        20,
    );

    // 1. Grayscale8Bit layer sampled at y = 200 (previously panicked out-of-bounds!)
    let mut gray_meta = LayerNodeMeta::new_raster("gray-1", "Gray");
    gray_meta.visible = true;
    let mut gray_node = LayerNode::new(gray_meta, TileFormat::Grayscale8Bit);
    let mut gray_raw = vec![0u8; (TILE_SIZE * TILE_SIZE) as usize];
    gray_raw[200 * (TILE_SIZE as usize) + 123] = 180;
    gray_node.grid.set_tile(
        TileCoord::new(0, 0),
        Arc::new(TileData::from_raw(
            TileFormat::Grayscale8Bit,
            TileKind::Raster,
            gray_raw,
        )),
    );
    doc.layers.insert(0, gray_node);

    let sampled_gray = pick_color_document_for_layer(&doc, 123, 200, false, Some("gray-1"), None);
    assert_eq!(
        (sampled_gray.r, sampled_gray.g, sampled_gray.b, sampled_gray.a),
        (180, 180, 180, 255)
    );

    // 2. Monochrome1Bit layer: pixel (0, 0) uses MSB 0x80, pixel (7, 0) uses LSB 0x01
    let mut mono_meta = LayerNodeMeta::new_raster("mono-1", "Mono");
    mono_meta.visible = true;
    let mut mono_node = LayerNode::new(mono_meta, TileFormat::Monochrome1Bit);
    let mut mono_raw = vec![0u8; TileFormat::Monochrome1Bit.byte_size()];
    mono_raw[0] = 0x80; // only bit 0 (x=0, y=0) set in MSB-first layout
    mono_node.grid.set_tile(
        TileCoord::new(0, 0),
        Arc::new(TileData::from_raw(
            TileFormat::Monochrome1Bit,
            TileKind::Raster,
            mono_raw,
        )),
    );
    doc.layers.insert(0, mono_node);

    let px0 = pick_color_document_for_layer(&doc, 0, 0, false, Some("mono-1"), None);
    let px7 = pick_color_document_for_layer(&doc, 7, 0, false, Some("mono-1"), None);
    assert_eq!(px0.a, 255);
    assert_eq!(px7.a, 0);
}

#[test]
fn test_png_decoder_rejects_invalid_palette_bit_depth_without_panicking() {
    // Minimal PNG with IHDR (1x1, bit_depth=16, color_type=3 indexed palette - invalid per PNG spec)
    let mut png = vec![137, 80, 78, 71, 13, 10, 26, 10];
    // IHDR length = 13
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&1u32.to_be_bytes()); // width
    png.extend_from_slice(&1u32.to_be_bytes()); // height
    png.push(16); // invalid bit_depth for color_type 3
    png.push(3); // indexed color
    png.push(0); // compression
    png.push(0); // filter
    png.push(0); // interlace
    png.extend_from_slice(&0u32.to_be_bytes()); // dummy CRC
    // IEND
    png.extend_from_slice(&0u32.to_be_bytes());
    png.extend_from_slice(b"IEND");
    png.extend_from_slice(&0u32.to_be_bytes());

    let res = decode_png_rgba8(&png);
    assert!(res.is_err());
}

#[test]
fn test_mask_add_undo_clears_has_mask_and_locked_clear_rejected() {
    let mut doc = Document::new_blank(
        "doc-mask",
        "Mask",
        CanvasDimensions {
            width: 64,
            height: 64,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        20,
    );
    let layer_id = doc.active_layer_id.clone().unwrap();

    // Locked layer cannot be cleared, deleted, or have its mask removed
    doc.layer_mut(&layer_id).unwrap().meta.locked = true;
    assert!(doc.clear_layer(&layer_id, true).is_err());
    assert!(doc.delete_layer(&layer_id, true).is_err());
    doc.layer_mut(&layer_id).unwrap().meta.locked = false;

    // Add mask, then verify locked layer cannot remove its mask
    doc.add_layer_mask(&layer_id, 255, true).unwrap();
    assert!(doc.layer(&layer_id).unwrap().grid.has_mask);
    doc.layer_mut(&layer_id).unwrap().meta.locked = true;
    assert!(doc.remove_layer_mask(&layer_id, false, true, None).is_err());
    assert!(doc.layer(&layer_id).unwrap().grid.has_mask);
    doc.layer_mut(&layer_id).unwrap().meta.locked = false;

    // Undo add_layer_mask -> both meta.has_mask and grid.has_mask must become false
    let undo_change = doc.undo();
    assert!(undo_change.layers_changed);
    assert!(!doc.layer(&layer_id).unwrap().grid.has_mask);
    assert!(!doc.layer(&layer_id).unwrap().meta.has_mask);

    // Folder/child lock hierarchy protection
    let folder_meta = LayerNodeMeta::new_folder("folder-lock-test", "Folder 1");
    let folder = doc.add_layer(folder_meta, None, false, false);
    let mut child_meta = LayerNodeMeta::new_raster("child-lock-test", "Child 1");
    child_meta.parent_id = Some(folder.id.clone());
    let child = doc.add_layer(child_meta, None, false, false);

    // Locked folder protects child from delete and clear
    doc.layer_mut(&folder.id).unwrap().meta.locked = true;
    assert!(doc.delete_layer(&folder.id, false).is_err());
    assert!(doc.delete_layer(&child.id, false).is_err());
    assert!(doc.clear_layer(&child.id, false).is_err());
    doc.layer_mut(&folder.id).unwrap().meta.locked = false;

    // Unlocked folder containing a locked child cannot be deleted
    doc.layer_mut(&child.id).unwrap().meta.locked = true;
    assert!(doc.delete_layer(&folder.id, false).is_err());
    assert!(doc.layer(&child.id).is_some());
    doc.layer_mut(&child.id).unwrap().meta.locked = false;

    // Once unlocked, folder deletion succeeds
    assert!(doc.delete_layer(&folder.id, false).is_ok());
    assert!(doc.layer(&folder.id).is_none());
    assert!(doc.layer(&child.id).is_none());
}

#[test]
fn test_paste_and_move_selection_undo_atomically_without_orphan_layers() {
    let mut doc = Document::new_blank(
        "doc-sel",
        "Sel",
        CanvasDimensions {
            width: 32,
            height: 32,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "#00000000",
        60.0,
        20,
    );
    let src_id = doc.active_layer_id.clone().unwrap();
    let initial_count = doc.layers.len();

    let blue = vec![0, 0, 255, 255].repeat(8 * 8);
    doc.layer_mut(&src_id)
        .unwrap()
        .grid
        .write_rgba8_rect(&blue, RectI32::new(4, 4, 8, 8), 128, None)
        .unwrap();

    // Paste selection into a new layer -> 1 Undo removes the pasted layer completely
    let clip = SelectionClipboard {
        x: 4,
        y: 4,
        width: 8,
        height: 8,
        rgba: blue.clone(),
        source_layer_name: "Layer 1".to_string(),
    };
    paste_selection(&mut doc, &clip, "pasted-1".to_string(), None).unwrap();
    assert_eq!(doc.layers.len(), initial_count + 1);
    let _ = doc.undo();
    assert_eq!(doc.layers.len(), initial_count);
    assert!(doc.layer("pasted-1").is_none());

    // Move selection to new layer -> 1 Undo removes moved layer AND restores source pixels
    select_rect(&mut doc, RectI32::new(4, 4, 8, 8), SelectionCombineMode::Replace);
    let moved = move_selection_to_new_layer(&mut doc, &src_id, "moved-1".to_string(), None).unwrap();
    assert_eq!(moved.as_deref(), Some("moved-1"));
    assert_eq!(doc.layers.len(), initial_count + 1);
    assert_eq!(
        pick_color_document_for_layer(&doc, 6, 6, false, Some(&src_id), None).a,
        0
    );
    let _ = doc.undo();
    assert_eq!(doc.layers.len(), initial_count);
    assert!(doc.layer("moved-1").is_none());
    assert_eq!(
        pick_color_document_for_layer(&doc, 6, 6, false, Some(&src_id), None).b,
        255
    );
}

#[test]
fn test_merge_folder_normalizes_passthrough_and_respects_nested_visibility() {
    let mut doc = Document::new_blank(
        "doc-merge",
        "Merge",
        CanvasDimensions {
            width: 16,
            height: 16,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "#00000000",
        60.0,
        20,
    );

    let mut folder = LayerNodeMeta::new_folder("f-root", "Group");
    folder.blend_mode = BlendMode::PassThrough;
    doc.add_layer(folder, Some(0), false, false);

    let mut hidden_sub = LayerNodeMeta::new_folder("f-hidden", "Hidden Sub");
    hidden_sub.parent_id = Some("f-root".to_string());
    hidden_sub.visible = false;
    doc.add_layer(hidden_sub, Some(1), false, false);

    let mut child = LayerNodeMeta::new_raster("c-hidden", "Hidden Child");
    child.parent_id = Some("f-hidden".to_string());
    child.visible = true;
    doc.add_layer(child, Some(2), false, false);
    let red = vec![255, 0, 0, 255].repeat(16 * 16);
    doc.layer_mut("c-hidden")
        .unwrap()
        .grid
        .write_rgba8_rect(&red, RectI32::new(0, 0, 16, 16), 128, None)
        .unwrap();

    doc.merge_folder("f-root", "merged-out", None).unwrap();
    let merged = doc.layer("merged-out").expect("merged layer created");
    assert_eq!(merged.meta.layer_type, LayerType::Raster);
    assert_eq!(merged.meta.blend_mode, BlendMode::Normal);
    // Child inside hidden subfolder must NOT bleed into merged pixels
    let px = pick_color_document_for_layer(&doc, 4, 4, false, Some("merged-out"), None);
    assert_eq!(px.a, 0);
}

#[test]
fn test_history_plan_jump_skips_selectively_undone_tombstones() {
    let mut stack = HistoryStack::new(10);
    for i in 1..=3 {
        let entry = HistoryEntry {
            meta: HistoryItemMeta {
                id: format!("e-{i}"),
                action_type: "brush".to_string(),
                label: format!("Stroke {i}"),
                timestamp: i as u64,
                time_formatted: "00:00:00".to_string(),
                thumbnail_url: String::new(),
                undone: false,
                layer_id: Some("l1".to_string()),
            },
            tile_deltas: Vec::new(),
            layer_tree_delta: None,
            canvas_resize_delta: None,
            document_state_delta: None,
            selection_delta: None,
            stroke_list_delta: None,
            content_delta: None,
            peer_id: Some("peer-a".to_string()),
            stroke_id: Some(format!("stroke-{i}")),
            is_mask_edit: false,
        };
        stack.push(entry);
    }
    // Selectively undo entry 2 (index 2: entries are 0=init, 1=e-1, 2=e-2, 3=e-3)
    let undone_idx = stack.find_and_mark_selective_undo(Some("peer-a"), Some("stroke-2"));
    assert_eq!(undone_idx, Some(2));
    let plan = stack.plan_jump(0);
    // Should undo e-3 (idx 3) and e-1 (idx 1), skipping tombstoned e-2 (idx 2)
    let indices: Vec<usize> = plan.iter().map(|&(idx, _)| idx).collect();
    assert_eq!(indices, vec![3, 1]);
}

#[test]
fn test_collab_tile_delta_rejects_truncated_lz4_and_subrect_without_panicking() {
    let mut doc = Document::new_blank(
        "doc-collab",
        "Collab",
        CanvasDimensions {
            width: 256,
            height: 256,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "#00000000",
        60.0,
        20,
    );
    let layer_id = doc.active_layer_id.clone().unwrap();

    // Build a malformed LZ4 packet whose decompressed length is 16 bytes (not 262,144)
    let short_compressed = lz4_flex::compress_prepend_size(&[1u8; 16]);
    let mut pkt = vec![0u8; TILE_PACKET_HEADER_BYTES];
    pkt[0] = 0x54; // 'T'
    pkt[1] = 0x44; // 'D'
    pkt[2] = 1; // version
    pkt[3] = TILE_CODEC_LZ4;
    pkt[4] = 4; // Color32Bit
    pkt[5] = 0; // Raster
    pkt.extend_from_slice(&short_compressed);
    let res = apply_tile_delta_packet(&mut doc, &layer_id, &pkt, false, None);
    assert!(res.is_err());

    // Build a malformed SUBRECT_LZ4 packet whose decompressed bytes are shorter than rw*rh*4
    let mut sub_pkt = vec![0u8; TILE_PACKET_HEADER_BYTES];
    sub_pkt[0] = 0x54;
    sub_pkt[1] = 0x44;
    sub_pkt[2] = 1;
    sub_pkt[3] = TILE_CODEC_SUBRECT_LZ4;
    sub_pkt[4] = 4;
    sub_pkt[5] = 0;
    // Subrect header: rx=0, ry=0, rw=16 (u16 LE), rh=16 (u16 LE) -> expects 1024 bytes, give 16
    sub_pkt.extend_from_slice(&[0u8, 0u8, 16, 0, 16, 0]);
    sub_pkt.extend_from_slice(&short_compressed);
    let res2 = apply_tile_delta_packet(&mut doc, &layer_id, &sub_pkt, false, None);
    assert!(res2.is_err());
}

/// Opaque black pixels for a rect of a text commit.
fn ink(rect: RectI32) -> Vec<u8> {
    [0, 0, 0, 255].repeat((rect.width * rect.height) as usize)
}

fn commit_text(doc: &mut Document, text: &str, rects: &[RectI32]) {
    let pixels: Vec<Vec<u8>> = rects.iter().map(|r| ink(*r)).collect();
    let rects: Vec<(RectI32, &[u8])> =
        rects.iter().copied().zip(pixels.iter().map(Vec::as_slice)).collect();
    doc.commit_text_layer("t", text, &serde_json::json!({ "text": text }), &rects, None)
        .unwrap();
}

/// Text, layer name and the drawn tiles of the text layer.
fn text_state(doc: &Document) -> Option<(String, String, Vec<TileCoord>)> {
    let node = doc.layer("t")?;
    let text = node.meta.text_data.as_ref().map_or(String::new(), |d| d["text"].as_str().unwrap().to_string());
    let mut tiles: Vec<TileCoord> = node.grid.tiles.keys().copied().collect();
    tiles.sort_unstable_by_key(|c| (c.ty, c.tx));
    Some((node.meta.name.clone(), text, tiles))
}

fn doc_with_added_text_layer() -> Document {
    let art = LayerNode::new(LayerNodeMeta::new_raster("art", "Art"), TileFormat::Color32Bit);
    let mut doc = Document::from_layers(
        "text-undo",
        "Text",
        CanvasDimensions { width: 4096, height: 4096, dpi: 72 },
        CanvasColorMode::Color,
        vec![art],
        Some("art".to_string()),
        20,
    );
    let mut meta = LayerNodeMeta::new_raster("t", "Text 1");
    meta.layer_type = LayerType::Text;
    doc.add_layer(meta, None, true, true);
    doc
}

#[test]
fn test_text_edit_is_one_undo_step_with_text_and_pixels() {
    let mut doc = doc_with_added_text_layer();
    // Large text arrives in several rects
    commit_text(&mut doc, "old", &[RectI32::new(0, 0, 1024, 64), RectI32::new(1024, 0, 512, 64)]);
    let old = text_state(&doc);
    let steps = doc.history.entries().len();

    commit_text(&mut doc, "new", &[RectI32::new(2048, 2048, 64, 64)]);
    let new = text_state(&doc);
    assert_eq!(doc.history.entries().len(), steps + 1);
    assert_ne!(old, new);

    let change = doc.undo();
    assert_eq!(text_state(&doc), old);
    assert!(change.layers_changed);
    // Collaborators get the old tiles back and the new ones emptied
    assert!(change.changed_tiles["t"].len() > old.as_ref().unwrap().2.len());
    doc.redo();
    assert_eq!(text_state(&doc), new);
}

#[test]
fn test_first_text_belongs_to_the_step_that_added_the_layer() {
    let mut doc = doc_with_added_text_layer();
    // The app stores the text data before the drawing arrives
    let mut metas: Vec<LayerNodeMeta> = doc.layers.iter().map(|l| l.meta.clone()).collect();
    metas.iter_mut().find(|m| m.id == "t").unwrap().text_data = Some(serde_json::json!({ "text": "first" }));
    doc.sync_layers_metadata(metas, Some("t".to_string()));
    let steps = doc.history.entries().len();
    commit_text(&mut doc, "first", &[RectI32::new(0, 0, 64, 64)]);
    let first = text_state(&doc);
    assert_eq!(doc.history.entries().len(), steps);

    doc.undo();
    assert_eq!(text_state(&doc), None);
    doc.redo();
    assert_eq!(text_state(&doc), first);

    // An edit right after is a step of its own
    commit_text(&mut doc, "second", &[RectI32::new(512, 0, 64, 64)]);
    doc.undo();
    assert_eq!(text_state(&doc), first);
    doc.undo();
    assert_eq!(text_state(&doc), None);
}

#[test]
fn test_first_text_finds_its_add_step_behind_strokes_of_others() {
    let mut doc = doc_with_added_text_layer();
    let steps = doc.history.entries().len();
    let rect = RectI32::new(0, 0, 8, 8);
    let peer = Some("peer".to_string());
    doc.ingest_dirty_rect("art", rect, &ink(rect), false, true, "brush", "Stroke", peer, None, None).unwrap();
    commit_text(&mut doc, "first", &[RectI32::new(0, 0, 64, 64)]);
    assert_eq!(doc.history.entries().len(), steps + 1);
    assert!(doc.selective_undo(Some("local"), None).applied);
    assert_eq!(text_state(&doc), None);
}

#[test]
fn test_undo_of_a_text_edit_keeps_the_layers_of_others() {
    let mut doc = doc_with_added_text_layer();
    commit_text(&mut doc, "old", &[RectI32::new(0, 0, 64, 64)]);
    commit_text(&mut doc, "new", &[RectI32::new(0, 0, 64, 64)]);
    doc.add_layer(LayerNodeMeta::new_raster("peer", "Peer"), None, false, false);
    assert!(doc.selective_undo(Some("local"), None).applied);
    assert_eq!(text_state(&doc).unwrap().1, "old");
    assert!(doc.layer("peer").is_some());
    assert!(doc.selective_redo(Some("local")).applied);
    assert_eq!(text_state(&doc).unwrap().1, "new");
    assert!(doc.layer("peer").is_some());
}

#[test]
fn test_undo_of_a_text_edit_keeps_the_newer_text_and_name_of_others() {
    let edit = |doc: &mut Document, name: &str, text: &str| {
        let mut metas: Vec<LayerNodeMeta> = doc.layers.iter().map(|l| l.meta.clone()).collect();
        let meta = metas.iter_mut().find(|m| m.id == "t").unwrap();
        meta.name = name.to_string();
        meta.text_data = Some(serde_json::json!({ "text": text }));
        doc.sync_layers_metadata(metas, None);
    };
    let mut doc = doc_with_added_text_layer();
    commit_text(&mut doc, "old", &[RectI32::new(0, 0, 64, 64)]);
    commit_text(&mut doc, "new", &[RectI32::new(0, 0, 64, 64)]);

    edit(&mut doc, "Renamed", "new");
    assert!(doc.selective_undo(Some("local"), None).applied);
    let (name, text, _) = text_state(&doc).unwrap();
    assert_eq!((name.as_str(), text.as_str()), ("Renamed", "old"));
    assert!(doc.selective_redo(Some("local")).applied);

    // A moved text is still the same one, also with numbers in another form
    let mut metas: Vec<LayerNodeMeta> = doc.layers.iter().map(|l| l.meta.clone()).collect();
    metas.iter_mut().find(|m| m.id == "t").unwrap().text_data =
        Some(serde_json::json!({ "text": "new", "x": 5 }));
    doc.sync_layers_metadata(metas, None);
    assert!(doc.selective_undo(Some("local"), None).applied);
    assert_eq!(doc.layer("t").unwrap().meta.text_data, Some(serde_json::json!({ "text": "old" })));
    assert!(doc.selective_redo(Some("local")).applied);

    // They move the text: same words, drawn elsewhere
    let redraw = |doc: &mut Document, x: i32| {
        let rect = RectI32::new(x, 512, 64, 64);
        let grid = &mut doc.layer_mut("t").unwrap().grid;
        grid.clear_raster();
        grid.write_rgba8_rect(&ink(rect), rect, 128, None).unwrap();
    };
    let mut moved = doc.clone_cow_snapshot();
    let mut metas: Vec<LayerNodeMeta> = moved.layers.iter().map(|l| l.meta.clone()).collect();
    metas.iter_mut().find(|m| m.id == "t").unwrap().text_data =
        Some(serde_json::json!({ "text": "new", "x": 1024 }));
    moved.sync_layers_metadata(metas, None);
    redraw(&mut moved, 1024);
    let (before, data) = (text_state(&moved), moved.layer("t").unwrap().meta.text_data.clone());
    moved.selective_undo(Some("local"), None);
    assert_eq!(text_state(&moved), before);
    assert_eq!(moved.layer("t").unwrap().meta.text_data, data);

    // Their text is redrawn here without a history step
    edit(&mut doc, "theirs", "theirs");
    redraw(&mut doc, 512);
    let theirs = text_state(&doc);
    doc.selective_undo(Some("local"), None);
    assert_eq!(text_state(&doc), theirs, "text and drawing stay");
    doc.selective_redo(Some("local"));
    assert_eq!(text_state(&doc), theirs);
}

/// Text layer, vector layer with two strokes and a frame folder, all at 50.0 like in an imported file.
fn doc_with_placed_content() -> Document {
    let mut doc = doc_with_added_text_layer();
    commit_text(&mut doc, "first", &[RectI32::new(0, 0, 32, 32)]);
    let rect = RectI32::new(50, 50, 64, 64);
    let data = serde_json::json!({ "text": "words", "x": 50.0, "y": 50.0 });
    doc.commit_text_layer("t", "words", &data, &[(rect, &ink(rect))], None).unwrap();
    let mut lines = LayerNodeMeta::new_raster("v", "Lines");
    lines.layer_type = LayerType::Vector;
    lines.vector_strokes = Some(crate::vector::layer::VectorLayerState::default());
    doc.add_layer(lines, None, false, false);
    let mut folder = LayerNodeMeta::new_raster("f", "Frames");
    folder.layer_type = LayerType::FrameFolder;
    folder.comic_frames = Some(frames_at(50.0));
    doc.add_layer(folder, None, false, false);
    doc
}

fn frames_at(x: f32) -> Vec<crate::document::ComicFrame> {
    serde_json::from_value(serde_json::json!([{
        "id": "p", "layerId": "f", "polygon": [{ "x": x, "y": 50.0 }, { "x": 900.0, "y": 50.0 }, { "x": 900.0, "y": 900.0 }],
        "borderWidth": 3.0, "gutterVertical": 10.0, "gutterHorizontal": 10.0, "clipChildren": true
    }]))
    .unwrap()
}

/// Extends the canvas by 512 px on the left, with the content as the app moves it.
fn extend_to_the_left(doc: &mut Document) {
    let contents: Vec<crate::history::ResizedContent> = serde_json::from_value(serde_json::json!([
        { "layerId": "t", "textData": { "text": "words", "x": 562, "y": 50 } },
        { "layerId": "v", "vectorStrokes": [{ "id": "a", "x": 562 }, { "id": "b", "x": 563 }] },
        { "layerId": "f", "comicFrames": frames_at(562.0) },
        { "layerId": "gone", "textData": { "text": "?" } }
    ]))
    .unwrap();
    let dims = CanvasDimensions { width: doc.dimensions.width + 512, ..doc.dimensions };
    doc.resize_canvas(dims, 512, 0, false, "#ffffff", true, contents, None).unwrap();
}

type ContentState = (Vec<(Option<serde_json::Value>, Option<crate::vector::layer::VectorLayerState>, bool)>, Vec<u8>, Vec<u8>);

/// Data of all layers and the text pixels at the old and the new place.
fn content_state(doc: &Document) -> ContentState {
    let pixels = |x| doc.layer("t").unwrap().grid.read_rgba8_rect(RectI32::new(x, 50, 8, 8), false, None).unwrap();
    let data = doc
        .layers
        .iter()
        .map(|l| (l.meta.text_data.clone(), l.meta.vector_strokes.clone(), l.meta.comic_frames == Some(frames_at(562.0))))
        .collect();
    (data, pixels(50), pixels(562))
}

/// What the app does with an undo result: it sends the layers back, 50.0 as 50.
fn sync_from_app(doc: &mut Document) {
    fn whole(v: &mut serde_json::Value) {
        match v {
            serde_json::Value::Array(a) => a.iter_mut().for_each(whole),
            serde_json::Value::Object(o) => o.values_mut().for_each(whole),
            serde_json::Value::Number(n) if n.is_f64() => *v = (n.as_f64().unwrap() as i64).into(),
            _ => {}
        }
    }
    let mut metas: Vec<LayerNodeMeta> = doc.layers.iter().map(|l| l.meta.clone()).collect();
    for meta in &mut metas {
        meta.text_data.iter_mut().for_each(whole);
    }
    doc.sync_layers_metadata(metas, None);
}

#[test]
fn test_canvas_resize_moves_text_strokes_and_frames_in_one_step() {
    let mut doc = doc_with_placed_content();
    let before = content_state(&doc);
    let steps = doc.history.entries().len();
    extend_to_the_left(&mut doc);
    let after = content_state(&doc);
    assert_eq!(doc.history.entries().len(), steps + 1);
    assert_eq!(doc.layer("t").unwrap().meta.text_data.as_ref().unwrap()["x"], 562);
    let v_strokes = doc.layer("v").unwrap().meta.vector_strokes.as_ref().unwrap();
    assert_eq!(v_strokes.order.len(), 2);
    assert_eq!(doc.layer("f").unwrap().meta.comic_frames, Some(frames_at(562.0)));
    assert!(after.1.iter().all(|&b| b == 0) && after.2.iter().any(|&b| b != 0), "pixels move once");

    for _ in 0..2 {
        let change = doc.undo();
        assert_eq!(content_state(&doc), before);
        assert!(change.layers_changed && change.dimensions_changed);
        assert_eq!(change.stroke_changes.len(), 1);
        sync_from_app(&mut doc);
        doc.redo();
        assert_eq!(content_state(&doc), after);
        sync_from_app(&mut doc);
    }

    // Edits on both sides of the resize go back and forth with it
    let rect = RectI32::new(600, 50, 64, 64);
    let data = serde_json::json!({ "text": "later", "x": 600 });
    doc.commit_text_layer("t", "later", &data, &[(rect, &ink(rect))], None).unwrap();
    let last = content_state(&doc);
    for _ in 0..3 {
        doc.undo();
    }
    for _ in 0..3 {
        doc.redo();
    }
    assert_eq!(content_state(&doc), last);
}

#[test]
fn test_undo_of_a_canvas_resize_ignores_the_last_bit_of_numbers() {
    let mut doc = doc_with_placed_content();
    let place = |x: f64| Some(serde_json::json!({ "text": "words", "x": x, "y": 50.0 }));
    doc.layer_mut("t").unwrap().meta.text_data = place(50.1);
    extend_to_the_left(&mut doc);
    // Reading JSON can round to the neighbouring number, in both directions
    for x in [562f64.next_up(), 562f64.next_down()] {
        doc.layer_mut("t").unwrap().meta.text_data = place(x);
        doc.undo();
        assert_eq!(doc.layer("t").unwrap().meta.text_data, place(50.1));
        doc.layer_mut("t").unwrap().meta.text_data = place(50.1f64.next_up());
        doc.redo();
        assert_eq!(doc.layer("t").unwrap().meta.text_data.as_ref().unwrap()["x"], 562);
    }
    // A small move is an edit
    doc.layer_mut("t").unwrap().meta.text_data = place(562.0001);
    doc.undo();
    assert_eq!(doc.layer("t").unwrap().meta.text_data, place(562.0001));
}

#[test]
fn test_undo_of_a_canvas_resize_keeps_edits_of_others() {
    let mut doc = doc_with_placed_content();
    extend_to_the_left(&mut doc);
    let mut metas: Vec<LayerNodeMeta> = doc.layers.iter().map(|l| l.meta.clone()).collect();
    let theirs = serde_json::json!({ "text": "theirs", "x": 600, "y": 50 });
    metas.iter_mut().find(|m| m.id == "t").unwrap().text_data = Some(theirs.clone());
    let strokes = metas.iter_mut().find(|m| m.id == "v").unwrap().vector_strokes.as_mut().unwrap();
    strokes.order.push(2);
    let mut their_frames = frames_at(562.0);
    their_frames[0].border_width = 9.0;
    metas.iter_mut().find(|m| m.id == "f").unwrap().comic_frames = Some(their_frames.clone());
    doc.sync_layers_metadata(metas, None);
    let rect = RectI32::new(600, 50, 64, 64);
    let grid = &mut doc.layer_mut("t").unwrap().grid;
    grid.clear_raster();
    grid.write_rgba8_rect(&ink(rect), rect, 128, None).unwrap();
    let drawing = |doc: &Document| {
        doc.layer("t").unwrap().grid.read_rgba8_rect(RectI32::new(0, 0, 1024, 128), false, None).unwrap()
    };
    let drawn = drawing(&doc);

    for is_undo in [true, false, true] {
        if is_undo {
            assert!(doc.selective_undo(Some("local"), None).applied);
        } else {
            assert!(doc.selective_redo(Some("local")).applied);
        }
        assert_eq!(doc.layer("t").unwrap().meta.text_data, Some(theirs.clone()));
        assert_eq!(drawing(&doc), drawn);
        assert_eq!(doc.layer("f").unwrap().meta.comic_frames, Some(their_frames.clone()));
        let strokes = doc.layer("v").unwrap().meta.vector_strokes.clone().unwrap();
        assert_eq!(strokes.order.len(), 3);
    }
}

#[test]
fn test_rasterizing_is_one_undo_step_for_this_layer_only() {
    let strokes_json = serde_json::json!([{ "id": "s1" }]);
    let mut doc = doc_with_added_text_layer();
    commit_text(&mut doc, "words", &[RectI32::new(0, 0, 64, 64)]);
    let mut lines = LayerNodeMeta::new_raster("v", "Lines");
    lines.layer_type = LayerType::Vector;
    lines.vector_strokes = Some(crate::vector::layer::VectorLayerState::default());
    doc.add_layer(lines, None, false, false);
    let rect = RectI32::new(0, 0, 64, 64);
    doc.layer_mut("v").unwrap().grid.write_rgba8_rect(&ink(rect), rect, 128, None).unwrap();
    let steps = doc.history.entries().len();
    let content = |doc: &Document, id: &str| {
        let meta = &doc.layer(id).unwrap().meta;
        (meta.layer_type, meta.text_data.clone(), meta.vector_strokes.clone())
    };

    for id in ["t", "v"] {
        let (before, tiles) = (content(&doc, id), text_state(&doc).unwrap().2);
        doc.rasterize_layer(id, false).unwrap();
        assert_eq!(content(&doc, id), (LayerType::Raster, None, None));
        assert_eq!(text_state(&doc).unwrap().2, tiles, "pixels stay");
        // Again does nothing
        doc.rasterize_layer(id, false).unwrap();
        assert_eq!(doc.history.entries().len(), steps + 1);

        doc.add_layer(LayerNodeMeta::new_raster(format!("peer-{id}"), "Peer"), None, false, false);
        assert!(doc.selective_undo(Some("local"), None).applied);
        assert_eq!(content(&doc, id), before);
        assert!(doc.layer(&format!("peer-{id}")).is_some());
        assert!(doc.selective_redo(Some("local")).applied);
        assert_eq!(content(&doc, id), (LayerType::Raster, None, None));
        doc.undo();
        assert_eq!(content(&doc, id), before);

        // Changed by a collaborator between undo and redo
        let node = doc.layer_mut(id).unwrap();
        node.meta.vector_strokes = (id == "v").then(|| crate::vector::layer::VectorLayerState::default());
        node.meta.text_data = (id == "t").then(|| serde_json::json!({ "text": "words", "x": 9 }));
        let theirs = content(&doc, id);
        doc.redo();
        assert_eq!(content(&doc, id), (LayerType::Raster, None, None));
        doc.undo();
        assert_eq!(content(&doc, id), theirs);

        // A collaborator paints on the mask, and draws a stroke that they take back
        let rect = RectI32::new(300, 300, 8, 8);
        let peer_draws = |doc: &mut Document, bytes: &[u8], is_mask: bool| {
            let peer = Some("peer".to_string());
            doc.ingest_dirty_rect(id, rect, bytes, is_mask, false, "brush", "Stroke", peer, None, None).unwrap();
        };
        doc.redo();
        peer_draws(&mut doc, &[90; 64], true);
        peer_draws(&mut doc, &ink(rect), false);
        peer_draws(&mut doc, &[0; 256], false);
        doc.undo();
        assert_eq!(content(&doc, id), theirs);

        // They clear the layer, or their stroke stays
        for is_cleared in [true, false] {
            doc.redo();
            let grid = doc.layer(id).unwrap().grid.clone_cow();
            if is_cleared {
                doc.clear_layer(id, false).unwrap();
            } else {
                peer_draws(&mut doc, &ink(rect), false);
            }
            for _ in 0..2 {
                doc.undo();
                assert_eq!(content(&doc, id), (LayerType::Raster, None, None));
                doc.redo();
            }
            doc.layer_mut(id).unwrap().grid = grid;
            doc.undo();
            assert_eq!(content(&doc, id), theirs);
        }
    }
    assert!(doc.rasterize_layer("missing", false).is_err());
}

#[test]
fn test_failed_text_commit_changes_nothing() {
    let mut doc = doc_with_added_text_layer();
    commit_text(&mut doc, "old", &[RectI32::new(0, 0, 64, 64)]);
    let old = text_state(&doc);
    let steps = doc.history.entries().len();
    let good = RectI32::new(256, 0, 64, 64);
    let pixels = ink(good);
    let rects = [(good, pixels.as_slice()), (good, &pixels[4..])];
    let text = serde_json::json!({ "text": "new" });
    assert!(doc.commit_text_layer("t", "new", &text, &rects, None).is_err());
    assert_eq!(text_state(&doc), old);
    assert_eq!(doc.history.entries().len(), steps);

    // Neither locked layers nor other ones take text
    doc.layer_mut("t").unwrap().meta.locked = true;
    assert!(doc.commit_text_layer("t", "new", &text, &[], None).is_err());
    assert_eq!(text_state(&doc), old);
    assert!(doc.commit_text_layer("art", "new", &text, &[], None).is_err());
}
