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

    // Locked layer cannot be cleared
    doc.layer_mut(&layer_id).unwrap().meta.locked = true;
    assert!(doc.clear_layer(&layer_id, true).is_err());
    doc.layer_mut(&layer_id).unwrap().meta.locked = false;

    // Add mask, then Undo -> both meta.has_mask and grid.has_mask must become false
    doc.add_layer_mask(&layer_id, 255, true).unwrap();
    assert!(doc.layer(&layer_id).unwrap().grid.has_mask);
    let undo_change = doc.undo();
    assert!(undo_change.layers_changed);
    assert!(!doc.layer(&layer_id).unwrap().grid.has_mask);
    assert!(!doc.layer(&layer_id).unwrap().meta.has_mask);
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
