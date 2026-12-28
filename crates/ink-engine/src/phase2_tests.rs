//! Comprehensive Phase 2 Rust unit & headless DX12 GPU verification suite.

use crate::document::{
    BlendMode, CanvasColorMode, CanvasDimensions, Document, DocumentManager, ExpressionColor,
    LayerNodeMeta, LayerPropsPatch, LayerType, PdfLinkedMeta,
};
use crate::io::{
    encode_cow_deltas_to_wal_payload, encode_document_checkpoint, parse_ink_document,
    replay_recovery_into_document, serialize_ink_document, WalRawEntry,
};
use crate::memory::{
    FileScratchBackend, GpuTileKey, GpuTilePool, InMemoryScratchBackend, MemoryBudgetConfig,
    ScratchBackend,
};
use crate::tiles::{
    pack_rgba8_to_1bit, pack_rgba8_to_8bit, rgba16f_to_rgba8_dithered, rgba16f_to_rgba8_lossless,
    rgba8_to_rgba16f, unpack_1bit_to_rgba8, unpack_8bit_to_rgba8, CowTileDelta, RectI32,
    SparseLayerGrid,
    TileCoord, TileData, TileFormat, TileKind, TileStorage, BYTES_16F, BYTES_1BIT, BYTES_32BIT,
    BYTES_8BIT, TILE_PIXELS, TILE_SIZE,
};
use crate::gpu::GpuRenderer;
use crate::SurfaceTarget;
use half::f16;
use std::sync::Arc;

#[test]
fn test_sparse_virtual_tiles_solid_color_and_compaction() {
    let mut grid = SparseLayerGrid::new(TileFormat::Color32Bit);
    assert_eq!(grid.tiles.len(), 0);

    // 4K solid white fill uses SolidColor tiles with ZERO 256 KB raw buffers allocated!
    grid.fill_solid_layer(4096, 4096, [255, 255, 255, 255]);
    assert_eq!(grid.tiles.len(), 16 * 16);
    for tile in grid.tiles.values() {
        assert!(matches!(
            tile.storage,
            TileStorage::SolidColor {
                rgba8: [255, 255, 255, 255],
                ..
            }
        ));
        assert_eq!(tile.ram_bytes(), 0);
    }

    // Mutate a single pixel at (10, 10) -> promotes ONLY tile (0,0) to Raw
    let red_px = [220u8, 30, 40, 255];
    let touched = grid
        .write_rgba8_rect(&red_px, RectI32::new(10, 10, 1, 1), 128, None)
        .expect("write failed");
    assert_eq!(touched, vec![TileCoord::new(0, 0)]);
    assert!(matches!(
        grid.tiles.get(&TileCoord::new(0, 0)).unwrap().storage,
        TileStorage::Raw(_)
    ));
    // Neighbor tile (1, 0) remains zero-allocation SolidColor
    assert!(matches!(
        grid.tiles.get(&TileCoord::new(1, 0)).unwrap().storage,
        TileStorage::SolidColor {
            rgba8: [255, 255, 255, 255],
            ..
        }
    ));

    // Read back exact pixel
    let read = grid
        .read_rgba8_rect(RectI32::new(10, 10, 1, 1), false, None)
        .expect("read failed");
    assert_eq!(read, red_px);

    // Paint the entire (0,0) tile transparent -> tile is pruned from sparse map completely
    let clear_tile = vec![0u8; BYTES_32BIT];
    grid.write_rgba8_rect(&clear_tile, RectI32::new(0, 0, 256, 256), 128, None)
        .expect("clear write failed");
    assert!(!grid.tiles.contains_key(&TileCoord::new(0, 0)));

    // Paint tile (2,2) solid blue -> auto-compacts back to zero-allocation SolidColor
    let mut blue_tile = vec![0u8; BYTES_32BIT];
    for px in blue_tile.chunks_exact_mut(4) {
        px.copy_from_slice(&[10, 80, 240, 255]);
    }
    grid.write_rgba8_rect(&blue_tile, RectI32::new(512, 512, 256, 256), 128, None)
        .expect("solid blue write failed");
    assert!(matches!(
        grid.tiles.get(&TileCoord::new(2, 2)).unwrap().storage,
        TileStorage::SolidColor {
            rgba8: [10, 80, 240, 255],
            ..
        }
    ));
}

#[test]
fn test_pixel_format_conversions_1bit_8bit_32bit_16f_and_bayer_dithering() {
    assert_eq!(TileFormat::Monochrome1Bit.byte_size(), BYTES_1BIT);
    assert_eq!(TileFormat::Grayscale8Bit.byte_size(), BYTES_8BIT);
    assert_eq!(TileFormat::Color32Bit.byte_size(), BYTES_32BIT);
    assert_eq!(TileFormat::Rgba16Float.byte_size(), BYTES_16F);

    // 1. Lossless Color32Bit <-> Rgba16Float round-trip for ALL 256 channel intensities
    let mut rgba_in = vec![0u8; BYTES_32BIT];
    for i in 0..TILE_PIXELS {
        let v = (i & 255) as u8;
        rgba_in[i * 4] = v;
        rgba_in[i * 4 + 1] = 255 - v;
        rgba_in[i * 4 + 2] = v.wrapping_mul(3);
        rgba_in[i * 4 + 3] = 255;
    }
    let mut f16_buf = vec![0u8; BYTES_16F];
    rgba8_to_rgba16f(&rgba_in, &mut f16_buf);
    let mut rgba_out = vec![0u8; BYTES_32BIT];
    rgba16f_to_rgba8_lossless(&f16_buf, &mut rgba_out);
    assert_eq!(rgba_in, rgba_out, "Color32Bit <-> Rgba16Float must be bit-exact lossless");

    // 2. Bayer 4x4 ordered dithering preserves exact 0 and 255 endpoints while dithering mid-values
    let mut grad_f16 = vec![0u8; BYTES_16F];
    for i in 0..TILE_PIXELS {
        let off = i * 8;
        let x = i % TILE_SIZE;
        let val = if x == 0 {
            0.0f32
        } else if x == 1 {
            1.0f32
        } else {
            // Exact half-step 127.5 / 255.0 where Bayer dithering produces balanced 127/128 pattern
            127.5 / 255.0
        };
        let h = f16::from_f32(val).to_le_bytes();
        let one = f16::from_f32(1.0).to_le_bytes();
        grad_f16[off..off + 2].copy_from_slice(&h);
        grad_f16[off + 2..off + 4].copy_from_slice(&h);
        grad_f16[off + 4..off + 6].copy_from_slice(&h);
        grad_f16[off + 6..off + 8].copy_from_slice(&one);
    }
    let mut dithered = vec![0u8; BYTES_32BIT];
    rgba16f_to_rgba8_dithered(&grad_f16, &mut dithered);
    // Exact 0 and 255 endpoints never get dither noise
    for y in 0..TILE_SIZE {
        assert_eq!(dithered[(y * TILE_SIZE) * 4], 0);
        assert_eq!(dithered[(y * TILE_SIZE + 1) * 4], 255);
    }
    // Mid-step region contains both 127 and 128 (anti-banding dithering active)
    let mut c127 = 0usize;
    let mut c128 = 0usize;
    for y in 0..16 {
        for x in 2..18 {
            let r = dithered[(y * TILE_SIZE + x) * 4];
            if r == 127 {
                c127 += 1;
            } else if r == 128 {
                c128 += 1;
            }
        }
    }
    assert!(c127 > 50 && c128 > 50, "Expected balanced Bayer 4x4 dither (127={c127}, 128={c128})");

    // 3. Grayscale8Bit pack/unpack (matches pixelCodec.ts: BT.601 luma, 0 -> transparent, v -> [v,v,v,255])
    let mut gray_raw = vec![0u8; BYTES_8BIT];
    pack_rgba8_to_8bit(&rgba_in, &mut gray_raw);
    let mut gray_rgba = vec![0u8; BYTES_32BIT];
    unpack_8bit_to_rgba8(&gray_raw, &mut gray_rgba);
    // Pixel (0,0) had R=0, G=255, B=0, A=255 -> luma = (255*587 + 500)/1000 = 150 -> [150, 150, 150, 255]
    assert_eq!(&gray_rgba[0..4], &[150, 150, 150, 255]);

    // 4. Monochrome1Bit pack/unpack
    let mut mono_in = vec![0u8; BYTES_32BIT];
    // Mark first 8 pixels alternating opaque black ink & transparent
    for x in 0..8 {
        if x % 2 == 0 {
            mono_in[x * 4..x * 4 + 4].copy_from_slice(&[0, 0, 0, 255]);
        }
    }
    let mut mono_raw = vec![0u8; BYTES_1BIT];
    pack_rgba8_to_1bit(&mono_in, &mut mono_raw, 128);
    let mut mono_out = vec![0u8; BYTES_32BIT];
    unpack_1bit_to_rgba8(&mono_raw, &mut mono_out, [0, 0, 0, 255], [0, 0, 0, 0]);
    for x in 0..8 {
        let expected = if x % 2 == 0 { [0, 0, 0, 255] } else { [0, 0, 0, 0] };
        assert_eq!(&mono_out[x * 4..x * 4 + 4], &expected);
    }
}

#[test]
fn test_per_layer_non_destructive_mask_tiles_and_apply_undo() {
    let mut doc = Document::new_blank(
        "doc-mask",
        "Mask Test",
        CanvasDimensions {
            width: 512,
            height: 512,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        50,
    );
    let top_id = doc.active_layer_id.clone().unwrap();

    // Paint a 16x16 opaque red square on Layer 1
    let mut red_rect = vec![0u8; 16 * 16 * 4];
    for px in red_rect.chunks_exact_mut(4) {
        px.copy_from_slice(&[255, 0, 0, 255]);
    }
    doc.ingest_dirty_rect(
        &top_id,
        RectI32::new(0, 0, 16, 16),
        &red_rect,
        false,
        true,
        "brush",
        "Red Square",
        None,
        None,
        None,
    )
    .expect("ingest raster failed");

    // Add reveal-all mask -> ZERO mask tiles allocated!
    doc.add_layer_mask(&top_id, 255, true)
        .expect("add_layer_mask failed");
    assert!(doc.layer(&top_id).unwrap().grid.has_mask);
    assert_eq!(doc.layer(&top_id).unwrap().grid.mask_tiles.len(), 0);

    // Mask out left half (8x16 -> alpha 0)
    let zero_mask = vec![0u8; 8 * 16];
    doc.ingest_dirty_rect(
        &top_id,
        RectI32::new(0, 0, 8, 16),
        &zero_mask,
        true,
        true,
        "mask",
        "Paint Mask",
        None,
        None,
        None,
    )
    .expect("ingest mask failed");
    assert_eq!(doc.layer(&top_id).unwrap().grid.mask_tiles.len(), 1);

    // Apply mask permanently onto raster
    doc.remove_layer_mask(&top_id, true, true, None)
        .expect("apply mask failed");
    assert!(!doc.layer(&top_id).unwrap().grid.has_mask);

    let px_masked = doc
        .layer(&top_id)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(2, 2, 1, 1), false, None)
        .unwrap();
    let px_visible = doc
        .layer(&top_id)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(10, 2, 1, 1), false, None)
        .unwrap();
    assert_eq!(px_masked[3], 0, "Masked pixel alpha must become 0 after apply");
    assert_eq!(px_visible, [255, 0, 0, 255], "Unmasked pixel must stay opaque red");

    // Undo apply mask -> mask & full red square both restored!
    doc.undo();
    assert!(doc.layer(&top_id).unwrap().grid.has_mask);
    let px_restored = doc
        .layer(&top_id)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(2, 2, 1, 1), false, None)
        .unwrap();
    assert_eq!(px_restored, [255, 0, 0, 255]);
}

#[test]
fn test_cow_arc_sharing_undo_redo_coalescing_and_canvas_resize() {
    let mut doc = Document::new_blank(
        "doc-cow",
        "CoW Test",
        CanvasDimensions {
            width: 512,
            height: 512,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        50,
    );
    let layer_id = doc.active_layer_id.clone().unwrap();

    // Paint 2 distinct tiles: (0,0) and (1,0)
    let green = [0u8, 200, 50, 255];
    let blue = [0u8, 80, 255, 255];
    doc.ingest_dirty_rect(
        &layer_id,
        RectI32::new(10, 10, 1, 1),
        &green,
        false,
        true,
        "brush",
        "Green Dot",
        None,
        None,
        None,
    )
    .unwrap();
    doc.ingest_dirty_rect(
        &layer_id,
        RectI32::new(300, 10, 1, 1),
        &blue,
        false,
        true,
        "brush",
        "Blue Dot",
        None,
        None,
        None,
    )
    .unwrap();

    // Duplicate layer -> O(1) Arc pointer sharing on BOTH tiles!
    doc.duplicate_layer(&layer_id, "layer-dup", true).unwrap();
    let orig_t0 = Arc::clone(doc.layer(&layer_id).unwrap().grid.tiles.get(&TileCoord::new(0, 0)).unwrap());
    let dup_t0 = Arc::clone(doc.layer("layer-dup").unwrap().grid.tiles.get(&TileCoord::new(0, 0)).unwrap());
    let orig_t1 = Arc::clone(doc.layer(&layer_id).unwrap().grid.tiles.get(&TileCoord::new(1, 0)).unwrap());
    let dup_t1 = Arc::clone(doc.layer("layer-dup").unwrap().grid.tiles.get(&TileCoord::new(1, 0)).unwrap());
    assert!(Arc::ptr_eq(&orig_t0, &dup_t0), "CoW duplicate must share untouched tile (0,0)");
    assert!(Arc::ptr_eq(&orig_t1, &dup_t1), "CoW duplicate must share untouched tile (1,0)");

    // Mutate ONLY tile (0,0) on duplicate -> (0,0) clones, (1,0) STAYS shared!
    doc.ingest_dirty_rect(
        "layer-dup",
        RectI32::new(12, 12, 1, 1),
        &[255, 255, 0, 255],
        false,
        true,
        "brush",
        "Yellow Dot",
        None,
        None,
        None,
    )
    .unwrap();
    let dup_t0_after = doc.layer("layer-dup").unwrap().grid.tiles.get(&TileCoord::new(0, 0)).unwrap();
    let dup_t1_after = doc.layer("layer-dup").unwrap().grid.tiles.get(&TileCoord::new(1, 0)).unwrap();
    assert!(!Arc::ptr_eq(&orig_t0, dup_t0_after), "Mutated tile (0,0) must split via CoW");
    assert!(Arc::ptr_eq(&orig_t1, dup_t1_after), "Untouched tile (1,0) must stay shared");

    // Slider coalesce_key: 3 rapid opacity updates collapse into 1 history entry
    let hist_before_slider = doc.history.len();
    for op in [0.8f32, 0.6, 0.4] {
        doc.update_layer_props(
            "layer-dup",
            LayerPropsPatch {
                opacity: Some(op),
                coalesce_key: Some("opacity:layer-dup".to_string()),
                record_history: Some(true),
                ..Default::default()
            },
            None,
        )
        .unwrap();
    }
    assert_eq!(doc.history.len(), hist_before_slider + 1, "Rapid slider edits must coalesce");
    assert!((doc.layer("layer-dup").unwrap().meta.opacity - 0.4).abs() < 1e-4);

    // Undo slider -> restores full 1.0 opacity in one step
    doc.undo();
    assert!((doc.layer("layer-dup").unwrap().meta.opacity - 1.0).abs() < 1e-4);
    doc.redo();
    assert!((doc.layer("layer-dup").unwrap().meta.opacity - 0.4).abs() < 1e-4);

    // Canvas resize/crop with offset + atomic undo/redo
    doc.resize_canvas(
        CanvasDimensions {
            width: 256,
            height: 256,
            dpi: 300,
        },
        -10,
        -10,
        false,
        "#ffffff",
        true,
        Vec::new(),
        None,
    )
    .unwrap();
    assert_eq!(doc.dimensions.width, 256);
    // Original green dot at (10,10) shifted by (-10,-10) is now at (0,0)!
    let shifted = doc
        .layer(&layer_id)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(0, 0, 1, 1), false, None)
        .unwrap();
    assert_eq!(shifted, green);

    // Undo canvas resize restores 512x512 and green dot back at (10,10)
    doc.undo();
    assert_eq!(doc.dimensions.width, 512);
    let orig_pos = doc
        .layer(&layer_id)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(10, 10, 1, 1), false, None)
        .unwrap();
    assert_eq!(orig_pos, green);
}

#[test]
fn test_collaborative_selective_undo_tombstones_and_conflict_protection() {
    let mut doc = Document::new_blank(
        "doc-collab",
        "Collab Room",
        CanvasDimensions {
            width: 512,
            height: 512,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        50,
    );
    let lid = doc.active_layer_id.clone().unwrap();

    // 1. Local peer paints uncontested tile (0,0) and soon-to-be-contested tile (1,0)
    doc.ingest_dirty_rect(
        &lid,
        RectI32::new(20, 20, 1, 1),
        &[255, 0, 0, 255],
        false,
        true,
        "brush",
        "Local Stroke 1",
        Some("local".to_string()),
        Some("stroke-local-1".to_string()),
        None,
    )
    .unwrap();

    // 2. Local peer paints tile (1,0) at (300, 20)
    doc.ingest_dirty_rect(
        &lid,
        RectI32::new(300, 20, 1, 1),
        &[0, 255, 0, 255],
        false,
        true,
        "brush",
        "Local Stroke 2",
        Some("local".to_string()),
        Some("stroke-local-2".to_string()),
        None,
    )
    .unwrap();

    // 3. Remote peer "peer-alice" paints on tile (1,0) at (305, 20) — bumps remote_epoch on (1,0)!
    doc.ingest_dirty_rect(
        &lid,
        RectI32::new(305, 20, 1, 1),
        &[0, 0, 255, 255],
        false,
        true,
        "brush",
        "Alice Stroke",
        Some("peer-alice".to_string()),
        Some("stroke-alice-1".to_string()),
        None,
    )
    .unwrap();

    // Selective undo of local's stroke-local-2 on contested tile (1,0) MUST preserve Alice's edit!
    let outcome_contested = doc.selective_undo(Some("local"), Some("stroke-local-2"));
    assert!(outcome_contested.applied);
    assert!(outcome_contested.preserved_peer_edits);
    assert_eq!(outcome_contested.contested_tile_count, 1);
    let alice_px = doc
        .layer(&lid)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(305, 20, 1, 1), false, None)
        .unwrap();
    assert_eq!(alice_px, [0, 0, 255, 255], "Alice's pixel on contested tile must be preserved");

    // Selective undo of local's uncontested stroke-local-1 on tile (0,0) reverts cleanly!
    let outcome_clean = doc.selective_undo(Some("local"), Some("stroke-local-1"));
    assert!(outcome_clean.applied);
    assert!(!outcome_clean.preserved_peer_edits);
    let reverted_px = doc
        .layer(&lid)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(20, 20, 1, 1), false, None)
        .unwrap();
    assert_eq!(reverted_px[3], 0, "Uncontested tile must revert to transparent");

    // Selective redo reapplies local's uncontested stroke
    let redo_outcome = doc.selective_redo(Some("local"));
    assert!(redo_outcome.applied);
    let restored_px = doc
        .layer(&lid)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(20, 20, 1, 1), false, None)
        .unwrap();
    assert_eq!(restored_px, [255, 0, 0, 255]);
}

#[test]
fn test_tiered_memory_lru_to_lz4_ram_to_scratch_disk_roundtrip() {
    let temp_dir = std::env::temp_dir().join(format!(
        "ink_engine_tiered_test_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let scratch: Arc<dyn ScratchBackend> =
        Arc::new(FileScratchBackend::new(temp_dir.clone(), true));

    // Tight 200 KB RAM budget to trigger both L2 LZ4 compression AND L3 Scratch Disk paging!
    let mut mgr = DocumentManager::new(
        MemoryBudgetConfig {
            ram_budget_bytes: 200 * 1024,
            vram_budget_bytes: 32 * 1024 * 1024,
            max_history_steps: 20,
            offload_inactive_tabs: true,
        },
        Arc::clone(&scratch),
    );

    mgr.create_document(
        "tab-1",
        "Tab 1",
        CanvasDimensions {
            width: 1024,
            height: 1024,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
    );

    // Write pseudo-random (harder to compress) tile data across 4 tiles = 1 MB raw (> 200 KB budget!)
    let mut expected_samples: Vec<(i32, i32, [u8; 4])> = Vec::new();
    {
        let doc = mgr.get_document_mut("tab-1").unwrap();
        let lid = doc.active_layer_id.clone().unwrap();
        for ty in 0..2 {
            for tx in 0..2 {
                let mut tile_buf = vec![0u8; BYTES_32BIT];
                let mut seed = (tx as u32 * 7919 + ty as u32 * 104729 + 17) as u64;
                for b in &mut tile_buf {
                    seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                    *b = ((seed >> 33) & 0xff) as u8;
                }
                // Force alpha opaque so tile isn't sparse-pruned
                for px in tile_buf.chunks_exact_mut(4) {
                    px[3] = 255;
                }
                expected_samples.push((
                    tx * 256 + 7,
                    ty * 256 + 13,
                    [
                        tile_buf[(13 * 256 + 7) * 4],
                        tile_buf[(13 * 256 + 7) * 4 + 1],
                        tile_buf[(13 * 256 + 7) * 4 + 2],
                        255,
                    ],
                ));
                doc.ingest_dirty_rect(
                    &lid,
                    RectI32::new(tx * 256, ty * 256, 256, 256),
                    &tile_buf,
                    false,
                    false,
                    "brush",
                    "Noise",
                    None,
                    None,
                    Some(scratch.as_ref()),
                )
                .unwrap();
            }
        }
    }

    let before_stats = mgr.memory_stats();
    assert!(before_stats.ram_total_bytes >= 4 * BYTES_32BIT as u64);

    // Open Tab 2 -> switches away from Tab 1 (triggers L2 LZ4 compression of inactive tab)
    mgr.create_document(
        "tab-2",
        "Tab 2",
        CanvasDimensions {
            width: 512,
            height: 512,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
    );

    // Enforce tight 200 KB budget -> pushes inactive tab-1's incompressible tiles to L3 Scratch Disk!
    let (_lz4_cnt, disk_cnt, freed) = mgr.enforce_memory_budget().expect("enforce_budget failed");
    let after_stats = mgr.memory_stats();
    assert!(disk_cnt > 0 || after_stats.disk_paged_tiles > 0, "Expected tiles paged to L3 scratch disk");
    assert!(freed > 0 && after_stats.ram_total_bytes < before_stats.ram_total_bytes);

    // Switch back to Tab 1 and verify EVERY pixel promotes bit-exact from L3 Scratch Disk!
    mgr.switch_document("tab-1").unwrap();
    let doc1 = mgr.get_document("tab-1").unwrap();
    let lid = doc1.active_layer_id.as_deref().unwrap();
    for (x, y, expected_px) in expected_samples {
        let got = doc1
            .layer(lid)
            .unwrap()
            .grid
            .read_rgba8_rect(RectI32::new(x, y, 1, 1), false, Some(scratch.as_ref()))
            .expect("L3 scratch readback failed");
        assert_eq!(got, expected_px, "L3 scratch disk round-trip pixel mismatch at ({x},{y})");
    }

    // Close documents cleans up scratch sessions
    assert!(mgr.close_document("tab-1"));
    assert!(mgr.close_document("tab-2"));
    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[test]
fn test_headless_dx12_gpu_tile_pool_lru_and_compute_mipmap_pyramid() {
    let _dx12_guard = crate::lock_dx12_test();
    let mut renderer = match GpuRenderer::new_with_vram(
        SurfaceTarget::Headless {
            width: 256,
            height: 256,
        },
        512,
        512,
        16 * BYTES_16F as u64, // Small 16-slot L1 pool to verify LRU eviction cleanly
    ) {
        Ok(r) => r,
        Err(err) => {
            eprintln!("Skipping headless DX12 GpuTilePool test (no adapter): {err}");
            return;
        }
    };

    let make_solid_tile = |rgba: [u8; 4]| TileData::new_solid(TileFormat::Color32Bit, TileKind::Raster, rgba);
    let t_tl = make_solid_tile([255, 0, 0, 255]); // Red
    let t_tr = make_solid_tile([0, 255, 0, 255]); // Green
    let t_bl = make_solid_tile([0, 0, 255, 255]); // Blue
    let t_br = make_solid_tile([255, 255, 255, 255]); // White

    let device = renderer.device().clone();
    let queue = renderer.queue().clone();
    let mut pool = GpuTilePool::new(&device, 16 * BYTES_32BIT as u64);
    assert_eq!(pool.capacity(), 16);

    pool.begin_frame();
    let d1 = pool.intern_doc("d1");
    let l1 = pool.intern_layer("l1");
    let s_tl = pool
        .ensure_tile_uploaded(
            &queue,
            GpuTileKey {
                doc_id: d1,
                layer_id: l1,
                lod: 0,
                coord: TileCoord::new(0, 0),
            },
            &t_tl,
            None,
        )
        .unwrap();
    let s_tr = pool
        .ensure_tile_uploaded(
            &queue,
            GpuTileKey {
                doc_id: d1,
                layer_id: l1,
                lod: 0,
                coord: TileCoord::new(1, 0),
            },
            &t_tr,
            None,
        )
        .unwrap();
    let s_bl = pool
        .ensure_tile_uploaded(
            &queue,
            GpuTileKey {
                doc_id: d1,
                layer_id: l1,
                lod: 0,
                coord: TileCoord::new(0, 1),
            },
            &t_bl,
            None,
        )
        .unwrap();
    let s_br = pool
        .ensure_tile_uploaded(
            &queue,
            GpuTileKey {
                doc_id: d1,
                layer_id: l1,
                lod: 0,
                coord: TileCoord::new(1, 1),
            },
            &t_br,
            None,
        )
        .unwrap();

    // Dispatch WGSL compute mipmap shader (4 LOD 0 quadrants -> 1 LOD 1 parent tile)
    let lod1_slot = pool.generate_mipmap_tile(
        &device,
        &queue,
        GpuTileKey {
            doc_id: d1,
            layer_id: l1,
            lod: 1,
            coord: TileCoord::new(0, 0),
        },
        [Some(s_tl), Some(s_tr), Some(s_bl), Some(s_br)],
        1,
    );
    assert_eq!(pool.stats().mipmaps_generated, 1);

    // Read back the LOD 1 RGBA8 slice from DX12 GPU VRAM and verify all 4 quadrants!
    let lod1_rgba8 = pool
        .readback_slot_rgba8(&device, &queue, lod1_slot)
        .expect("GPU readback failed");
    assert_eq!(lod1_rgba8.len(), BYTES_32BIT);

    let px_at = |x: usize, y: usize| -> [u8; 4] {
        let o = (y * TILE_SIZE + x) * 4;
        [lod1_rgba8[o], lod1_rgba8[o + 1], lod1_rgba8[o + 2], lod1_rgba8[o + 3]]
    };
    assert_eq!(px_at(32, 32), [255, 0, 0, 255], "LOD 1 TL quadrant must be Red");
    assert_eq!(px_at(192, 32), [0, 255, 0, 255], "LOD 1 TR quadrant must be Green");
    assert_eq!(px_at(32, 192), [0, 0, 255, 255], "LOD 1 BL quadrant must be Blue");
    assert_eq!(px_at(192, 192), [255, 255, 255, 255], "LOD 1 BR quadrant must be White");

    // Verify SolidColor deduplication collapses 20 identical solid-red tiles onto the existing shared slot
    let l_solid = pool.intern_layer("l_solid");
    for i in 0..20i32 {
        let _ = pool
            .ensure_tile_uploaded(
                &queue,
                GpuTileKey {
                    doc_id: d1,
                    layer_id: l_solid,
                    lod: 0,
                    coord: TileCoord::new(i, 0),
                },
                &t_tl,
                None,
            )
            .unwrap();
    }
    assert_eq!(
        pool.stats().slots_used,
        5,
        "20 identical SolidColor tiles must share 1 VRAM slot (4 solid + 1 LOD1 = 5)"
    );

    // Verify LRU eviction triggers cleanly when exceeding the 16-slot VRAM capacity with non-solid tiles
    let mut non_solid_raw = vec![0u8; BYTES_32BIT];
    non_solid_raw[0..4].copy_from_slice(&[255, 0, 0, 255]);
    non_solid_raw[4..8].copy_from_slice(&[0, 255, 0, 255]);
    let non_solid_tile = TileData::from_raw(TileFormat::Color32Bit, TileKind::Raster, non_solid_raw);
    let l_evict = pool.intern_layer("l_evict");
    for i in 0..20i32 {
        pool.begin_frame();
        let _ = pool
            .ensure_tile_uploaded(
                &queue,
                GpuTileKey {
                    doc_id: d1,
                    layer_id: l_evict,
                    lod: 0,
                    coord: TileCoord::new(i, 0),
                },
                &non_solid_tile,
                None,
            )
            .unwrap();
    }
    let st = pool.stats();
    assert_eq!(st.slots_used, 16);
    assert!(st.evictions >= 9, "Expected LRU evictions when exceeding 16 slots, got {}", st.evictions);

    // Also verify GpuRenderer::sync_document uploads dirty tiles + compute mipmaps + display texture
    let mut doc = Document::new_blank(
        "doc-gpu-sync",
        "GPU Sync",
        CanvasDimensions {
            width: 512,
            height: 512,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        20,
    );
    renderer
        .sync_document(&mut doc, Some(&InMemoryScratchBackend::new()))
        .expect("GpuRenderer::sync_document failed");
    assert!(!doc.dirty_for_render);
    assert!(renderer.gpu_pool_stats().slots_used > 0);
}

/// The RGBA8 atlas → `Rgba16Float` working-tile expansion (Natural Paint init) must read the
/// requested slot (non-zero `first_instance` on DX12) and reproduce every byte as `b / 255`.
#[test]
fn test_headless_dx12_atlas_slot_expands_to_rgba16f_exactly() {
    let _dx12_guard = crate::lock_dx12_test();
    let renderer = match GpuRenderer::new(
        SurfaceTarget::Headless {
            width: 256,
            height: 256,
        },
        512,
        512,
    ) {
        Ok(r) => r,
        Err(err) => {
            eprintln!("Skipping atlas slot→f16 test (no adapter): {err}");
            return;
        }
    };
    let device = renderer.device().clone();
    let queue = renderer.queue().clone();
    let mut pool = GpuTilePool::new(&device, 16 * BYTES_32BIT as u64);

    // Slot 0 gets a decoy, slot 5 the gradient we expect back.
    let decoy = vec![7u8; BYTES_32BIT];
    let mut grad = vec![0u8; BYTES_32BIT];
    for y in 0..TILE_SIZE {
        for x in 0..TILE_SIZE {
            let o = (y * TILE_SIZE + x) * 4;
            grad[o] = x as u8;
            grad[o + 1] = y as u8;
            grad[o + 2] = (x ^ y) as u8;
            grad[o + 3] = ((x + 3 * y) % 256) as u8;
        }
    }
    pool.upload_rgba8_slot(&queue, 0, &decoy);
    pool.upload_rgba8_slot(&queue, 5, &grad);

    let dst = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("test-slot-to-f16-dst"),
        size: wgpu::Extent3d {
            width: TILE_SIZE as u32,
            height: TILE_SIZE as u32,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba16Float,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let dst_view = dst.create_view(&wgpu::TextureViewDescriptor::default());
    let staging = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("test-slot-to-f16-staging"),
        size: BYTES_16F as u64,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
    pool.encode_copy_slot_to_rgba16f(&device, &mut encoder, 5, &dst_view);
    encoder.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture: &dst,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &staging,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some((TILE_SIZE * 8) as u32),
                rows_per_image: Some(TILE_SIZE as u32),
            },
        },
        wgpu::Extent3d {
            width: TILE_SIZE as u32,
            height: TILE_SIZE as u32,
            depth_or_array_layers: 1,
        },
    );
    queue.submit(Some(encoder.finish()));
    let slice = staging.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |res| {
        let _ = tx.send(res);
    });
    crate::gpu_sync::wait_for_buffer_map(&device, &staging, None, &rx, "slot→f16 readback")
        .expect("map slot→f16 readback");
    let raw16 = slice.get_mapped_range().expect("mapped range").to_vec();
    staging.unmap();

    // f16 has 11 bits of mantissa: every b/255 round-trips back to the same byte.
    let mut back = vec![0u8; BYTES_32BIT];
    rgba16f_to_rgba8_lossless(&raw16, &mut back);
    assert_eq!(back, grad, "atlas slot 5 must expand to Rgba16Float bit-exactly");
}

#[test]
fn test_zero_copy_ink_roundtrip_wal_recovery_and_timelapse_png() {
    let mut doc = Document::new_blank(
        "doc-io",
        "Manga Page 01",
        CanvasDimensions {
            width: 512,
            height: 512,
            dpi: 600,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        50,
    );

    // Add a monochrome ink layer inside a folder
    let folder = LayerNodeMeta::new_folder("folder-ink", "Inks");
    doc.add_layer(folder, Some(0), false, true);

    let mut mono_meta = LayerNodeMeta::new_raster("layer-mono", "Lineart");
    mono_meta.parent_id = Some("folder-ink".to_string());
    mono_meta.expression_color = Some(ExpressionColor::Monochrome);
    mono_meta.blend_mode = BlendMode::Multiply;
    mono_meta.opacity = 0.85;
    doc.add_layer(mono_meta, Some(1), true, true);

    // Paint black stroke into monochrome layer + add partial mask
    let mut ink_box = vec![0u8; 32 * 32 * 4];
    for px in ink_box.chunks_exact_mut(4) {
        px.copy_from_slice(&[0, 0, 0, 255]);
    }
    doc.ingest_dirty_rect(
        "layer-mono",
        RectI32::new(64, 64, 32, 32),
        &ink_box,
        false,
        true,
        "brush",
        "Ink Box",
        None,
        None,
        None,
    )
    .unwrap();
    doc.add_layer_mask("layer-mono", 255, true).unwrap();
    doc.ingest_dirty_rect(
        "layer-mono",
        RectI32::new(64, 64, 16, 32),
        &vec![128u8; 16 * 32],
        true,
        true,
        "mask",
        "Half Mask",
        None,
        None,
        None,
    )
    .unwrap();

    // 1. Parallel .ink v2 ZIP save & reload round-trip
    let saved = serialize_ink_document(&doc, 1, None).expect("serialize_ink_document failed");
    assert!(saved.bytes.starts_with(b"PK\x03\x04"));
    assert!(saved.preview_png.as_ref().map(|p| p.starts_with(b"\x89PNG")).unwrap_or(false));
    assert!(saved.tile_count >= 5); // 4 bg + 1 mono
    assert_eq!(saved.mask_count, 1);

    let reloaded = parse_ink_document(&saved.bytes, "doc-io-reload", "Manga Page 01", 50)
        .expect("parse_ink_document failed");
    assert_eq!(reloaded.dimensions, doc.dimensions);
    assert_eq!(reloaded.layers.len(), doc.layers.len());
    let mono_reloaded = reloaded.layer("layer-mono").expect("missing mono layer");
    assert_eq!(mono_reloaded.meta.expression_color, Some(ExpressionColor::Monochrome));
    assert_eq!(mono_reloaded.meta.blend_mode, BlendMode::Multiply);
    assert!(mono_reloaded.grid.has_mask);
    assert!(mono_reloaded.meta.thumbnail_url.is_some());
    assert!(mono_reloaded.meta.mask_thumbnail_url.is_some());

    let ink_px = mono_reloaded
        .grid
        .read_rgba8_rect(RectI32::new(70, 70, 1, 1), false, None)
        .unwrap();
    assert_eq!(ink_px, [0, 0, 0, 255]);
    let mask_px = mono_reloaded
        .grid
        .read_mask8_rect(RectI32::new(70, 70, 1, 1), None)
        .unwrap();
    assert_eq!(mask_px, vec![128u8]);

    // 2. Crash recovery checkpoint (INKG v1) + WAL tile delta (TD v1) replay
    let (manifest_json, checkpoint_bytes, thumb_png) =
        encode_document_checkpoint(&doc, None).expect("encode_document_checkpoint failed");
    assert!(thumb_png.starts_with(b"\x89PNG"));

    // Record an extra stroke AFTER checkpoint as a WAL entry
    let top_layer = doc.layer("layer-mono").unwrap();
    let before_snap = top_layer.grid.snapshot_all_cow(TileKind::Raster);
    let mut after_grid = top_layer.grid.clone_cow();
    after_grid
        .write_rgba8_rect(&[0, 0, 0, 255], RectI32::new(200, 200, 1, 1), 128, None)
        .unwrap();
    let wal_deltas = after_grid.diff_from_full_snapshot("layer-mono", TileKind::Raster, &before_snap);
    let wal_payload =
        encode_cow_deltas_to_wal_payload(&wal_deltas, None).expect("WAL encode failed");

    let (recovered, strokes_replayed, _) = replay_recovery_into_document(
        "doc-recovered",
        &manifest_json,
        Some(&checkpoint_bytes),
        &[WalRawEntry {
            entry_type: 1,
            payload: wal_payload,
        }],
        50,
    )
    .expect("replay_recovery_into_document failed");
    assert_eq!(strokes_replayed, 1);
    let wal_px = recovered
        .layer("layer-mono")
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(200, 200, 1, 1), false, None)
        .unwrap();
    assert_eq!(wal_px, [0, 0, 0, 255], "Post-checkpoint WAL stroke must replay accurately");

    // 2b. Raster-journal style frames (current state only, no `before`) followed by an eraser
    // that clears the whole tile: replay must remove the tile WITHOUT converting the 1-bit
    // layer to 32-bit color (removal frames carry only a placeholder format byte).
    let mono_fmt = doc.layer("layer-mono").unwrap().grid.format;
    let journal_stroke: Vec<CowTileDelta> = wal_deltas
        .iter()
        .map(|d| CowTileDelta {
            before: None,
            ..d.clone()
        })
        .collect();
    let erased_coord = journal_stroke[0].coord;
    let journal_erase = vec![CowTileDelta {
        layer_id: "layer-mono".to_string(),
        kind: TileKind::Raster,
        coord: erased_coord,
        before: None,
        after: None,
        remote_epoch: 0,
    }];
    let (recovered2, replayed2, _) = replay_recovery_into_document(
        "doc-recovered-2",
        &manifest_json,
        Some(&checkpoint_bytes),
        &[
            WalRawEntry {
                entry_type: 1,
                payload: encode_cow_deltas_to_wal_payload(&journal_stroke, None).unwrap(),
            },
            WalRawEntry {
                entry_type: 1,
                payload: encode_cow_deltas_to_wal_payload(&journal_erase, None).unwrap(),
            },
        ],
        50,
    )
    .expect("journal replay failed");
    assert_eq!(replayed2, 2);
    let mono_rec = recovered2.layer("layer-mono").unwrap();
    assert_eq!(
        mono_rec.grid.format, mono_fmt,
        "eraser removal frame must not change the layer's storage format"
    );
    assert!(
        mono_rec.grid.get_tile(erased_coord).is_none(),
        "erased tile must be removed on replay"
    );

    // 3. Flattened PNG timelapse frame generation
    let (fw, fh, png) = doc
        .render_flattened_png(256, true, None)
        .expect("render_flattened_png failed");
    assert_eq!((fw, fh), (256, 256));
    assert!(png.starts_with(b"\x89PNG"));
}

#[test]
fn animation_timeline_survives_ink_save_and_crash_recovery_checkpoint() {
    let mut doc = Document::new_blank(
        "doc-anim",
        "test.ink",
        CanvasDimensions {
            width: 640,
            height: 480,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        50,
    );
    let mut cels = serde_json::Map::new();
    for frame in 0..20u32 {
        let id = format!("layer-cel-{}-1700000000000-{}", frame + 1, frame + 1);
        doc.add_layer(
            LayerNodeMeta::new_raster(&id, format!("Cel Frame {}", frame + 1)),
            Some(0),
            false,
            false,
        );
        cels.insert(frame.to_string(), serde_json::Value::String(id));
    }
    let anim = serde_json::json!({
        "fps": 12,
        "totalFrames": 24,
        "currentFrame": 3,
        "cels": cels,
        "onionSkin": {
            "enabled": true,
            "prevFrames": 2,
            "nextFrames": 2,
            "prevTint": "#00bcd4",
            "nextTint": "#ec4899",
            "opacity": 0.35
        },
        "isPlaying": false,
        "loop": true
    });
    doc.animation_timeline = Some(anim.clone());
    doc.perspective_ruler = Some(serde_json::json!({ "enabled": true, "type": "2-point" }));
    doc.straight_ruler = Some(serde_json::json!({ "enabled": true, "angle": 15.0 }));

    // 1. `.ink` serialize + parse roundtrip
    let saved = serialize_ink_document(&doc, 1, None).expect("serialize_ink_document failed");
    let reloaded = parse_ink_document(&saved.bytes, "test.ink", "doc-anim-reloaded", 50)
        .expect("parse_ink_document failed");
    assert_eq!(reloaded.animation_timeline, Some(anim.clone()));
    assert_eq!(reloaded.perspective_ruler, doc.perspective_ruler);
    assert_eq!(reloaded.straight_ruler, doc.straight_ruler);

    // 2. Crash recovery checkpoint + replay roundtrip
    let (manifest_json, checkpoint_bytes, _thumb) =
        encode_document_checkpoint(&doc, None).expect("encode_document_checkpoint failed");
    let (recovered, _, _) = replay_recovery_into_document(
        "doc-anim-recovered",
        &manifest_json,
        Some(&checkpoint_bytes),
        &[],
        50,
    )
    .expect("replay_recovery_into_document failed");
    assert_eq!(
        recovered.animation_timeline,
        Some(anim),
        "animation timeline cels must survive crash recovery"
    );
    assert_eq!(recovered.perspective_ruler, doc.perspective_ruler);
    assert_eq!(recovered.straight_ruler, doc.straight_ruler);
}

#[test]
fn test_pdf_linked_layer_ingests_transient_render_tiles() {
    // TASK-214 follow-up: the web PDF pipeline ingests rendered page tiles into
    // PdfLinked layers (via `native_engine_ingest_dirty_rect`) so the engine
    // compositor draws the PDF underneath the ink layers. The ingest path must
    // accept PdfLinked layers, keep opaque tiles, drop fully transparent ones,
    // and keep `has_tiles()` false so serialization/WAL/collab never persist
    // the tiles (they stay transient render caches; the .noteink keeps only
    // the PdfLinked metadata + the packed source PDF).
    let mut doc = Document::new_blank(
        "doc-pdf-tiles",
        "PDF Tile Test",
        CanvasDimensions {
            width: 512,
            height: 512,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        50,
    );
    let mut pdf_meta = LayerNodeMeta::new_raster("pdf-layer", "PDF Page 1");
    pdf_meta.layer_type = LayerType::PdfLinked;
    pdf_meta.pdf_linked = Some(PdfLinkedMeta {
        source_id: "src-test".to_string(),
        page_index: 0,
        crop_rect: None,
        transform: None,
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        render_bg: Some("opaque".to_string()),
    });
    doc.add_layer(pdf_meta, Some(0), false, false);

    // 1. Opaque tile with content -> tile allocated, pixels survive intact.
    let mut rgba = vec![0u8; 64 * 64 * 4];
    for px in rgba.chunks_exact_mut(4) {
        px.copy_from_slice(&[0, 0, 255, 255]);
    }
    doc.ingest_dirty_rect(
        "pdf-layer",
        RectI32::new(0, 0, 64, 64),
        &rgba,
        false,
        false,
        "raster",
        "PDF Page",
        None,
        None,
        None,
    )
    .expect("ingest into PdfLinked layer failed");

    let node = doc.layer("pdf-layer").expect("pdf layer missing");
    assert_eq!(
        node.grid.tiles.len(),
        1,
        "opaque PDF render tile must be allocated on the PdfLinked layer"
    );
    let px = node
        .grid
        .read_rgba8_rect(RectI32::new(32, 32, 1, 1), false, None)
        .expect("read pdf tile pixel failed");
    assert_eq!(px, [0, 0, 255, 255], "PDF tile pixels must survive ingest");

    // 2. Fully transparent rect in a different tile region -> dropped (no waste).
    let transparent = vec![0u8; 64 * 64 * 4];
    doc.ingest_dirty_rect(
        "pdf-layer",
        RectI32::new(256, 256, 64, 64),
        &transparent,
        false,
        false,
        "raster",
        "PDF Page",
        None,
        None,
        None,
    )
    .expect("transparent ingest failed");
    let node = doc.layer("pdf-layer").expect("pdf layer missing");
    assert_eq!(
        node.grid.tiles.len(),
        1,
        "fully transparent PDF tile must be dropped instead of allocated"
    );

    // 3. PdfLinked stays metadata-only for serialization/WAL/collab gating.
    assert!(
        !LayerType::PdfLinked.has_tiles(),
        "PdfLinked must keep has_tiles() == false so tiles stay transient"
    );
}

#[test]
fn test_pdf_linked_layer_quad_slots_transient_and_not_serialized() {
    use crate::document::LayerQuadSlot;
    use crate::io::ink_format::{parse_zip_directory, serialize_ink_document};
    use crate::io::noteink_njn::{serialize_noteink_document, NoteinkPage, NoteinkSource};

    let mut doc = Document::new_blank(
        "doc-pdf-quad",
        "PDF Quad Test",
        CanvasDimensions {
            width: 256,
            height: 256,
            dpi: 300,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        50,
    );
    let mut pdf_meta = LayerNodeMeta::new_raster("pdf-quad-layer", "PDF Page 1");
    pdf_meta.layer_type = LayerType::PdfLinked;
    pdf_meta.pdf_linked = Some(PdfLinkedMeta {
        source_id: "src-quad".to_string(),
        page_index: 0,
        crop_rect: None,
        transform: None,
        opacity: 1.0,
        blend_mode: BlendMode::Normal,
        render_bg: Some("opaque".to_string()),
    });
    // Put PdfLinked BELOW the default raster layer (index 1, right above bg or bottommost).
    doc.add_layer(pdf_meta, Some(1), false, false);

    // 1. Set base quad (2x2 solid red) covering full doc [0, 0, 256, 256].
    let base_rgba = vec![
        255, 0, 0, 255, 255, 0, 0, 255,
        255, 0, 0, 255, 255, 0, 0, 255,
    ];
    let v_base = doc
        .set_layer_quad("pdf-quad-layer", LayerQuadSlot::Base, [0.0, 0.0, 256.0, 256.0], 2, 2, base_rgba)
        .expect("set base quad failed");
    assert!(v_base > 0);
    assert!(doc.layer("pdf-quad-layer").unwrap().grid.tiles.is_empty());
    assert!(!LayerType::PdfLinked.has_tiles());

    // 2. Set LOD quad (2x2 solid blue) covering sub-rect [64, 64, 64, 64].
    let lod_rgba = vec![
        0, 0, 255, 255, 0, 0, 255, 255,
        0, 0, 255, 255, 0, 0, 255, 255,
    ];
    let v_lod = doc
        .set_layer_quad("pdf-quad-layer", LayerQuadSlot::Lod, [64.0, 64.0, 64.0, 64.0], 2, 2, lod_rgba)
        .expect("set lod quad failed");
    assert!(v_lod > v_base);

    // Sampling prefers LOD inside sub-rect and falls back to base outside.
    let q = doc.layer_quad("pdf-quad-layer").expect("quad missing");
    assert_eq!(q.sample_doc_rgba8(10.0, 10.0), Some([255, 0, 0, 255]));
    assert_eq!(q.sample_doc_rgba8(96.0, 96.0), Some([0, 0, 255, 255]));

    // CPU composite fallback renders base + LOD in layer z-order.
    let comp = crate::io::compositor_cpu::composite_document_full_rgba(&doc, None)
        .expect("cpu composite failed");
    let px = |x: usize, y: usize| -> [u8; 4] {
        let i = (y * 256 + x) * 4;
        [comp[i], comp[i + 1], comp[i + 2], comp[i + 3]]
    };
    assert_eq!(px(10, 10), [255, 0, 0, 255]);
    assert_eq!(px(96, 96), [0, 0, 255, 255]);

    // 3. Serialization (.ink and .noteink) must NEVER persist quad bytes or tiles for PdfLinked.
    let ink = serialize_ink_document(&doc, 1, None).expect("serialize_ink failed");
    let ink_entries = parse_zip_directory(&ink.bytes).unwrap();
    let ink_names: Vec<&str> = ink_entries.iter().map(|e| e.name.as_str()).collect();
    assert!(
        !ink_names
            .iter()
            .any(|n| n.starts_with("tiles/") && n.contains("pdf-quad-layer") || n.contains("quad-slot")),
        ".ink archive must never store transient quad buffers, found entries: {ink_names:?}"
    );
    let pages = [NoteinkPage {
        id: "p1".to_string(),
        template: None,
        document: &doc,
    }];
    let pdf_bytes = b"%PDF-1.4\n%%EOF".to_vec();
    let sources = [NoteinkSource {
        id: "src-quad".to_string(),
        kind: "pdf",
        sha256: None,
        page_count: Some(1),
        title: None,
        embed_mode: None,
        bytes: Some(pdf_bytes.as_slice()),
    }];
    let noteink = serialize_noteink_document(&pages, &sources, "Quad NB", true, 1, None)
        .expect("serialize_noteink failed");
    let noteink_entries = parse_zip_directory(&noteink.bytes).unwrap();
    let noteink_names: Vec<&str> = noteink_entries.iter().map(|e| e.name.as_str()).collect();
    assert!(
        !noteink_names.iter().any(|n| n.contains("pdf-quad-layer")),
        ".noteink archive must never store transient quad buffers or tiles, found entries: {noteink_names:?}"
    );
    // Also assert neither manifest JSON nor any non-preview entry contains the raw quad payload.
    assert!(
        !ink_names.iter().any(|n| n.contains("pdf-quad-layer")),
        "expected no pdf-quad-layer entries in .ink, got: {ink_names:?}"
    );

    // 4. Clear LOD only -> base remains; clear all -> entry removed.
    doc.clear_layer_quad("pdf-quad-layer", Some(LayerQuadSlot::Lod))
        .expect("clear lod failed");
    let q = doc.layer_quad("pdf-quad-layer").expect("base should survive lod clear");
    assert!(q.base.is_some());
    assert!(q.lod.is_none());
    assert_eq!(q.sample_doc_rgba8(96.0, 96.0), Some([255, 0, 0, 255]));

    doc.clear_layer_quad("pdf-quad-layer", None)
        .expect("clear all quads failed");
    assert!(doc.layer_quad("pdf-quad-layer").is_none());

    // 5. Validation errors: bad slot, bad dims, bad buffer length.
    assert!(LayerQuadSlot::parse("invalid").is_err());
    assert!(doc
        .set_layer_quad("pdf-quad-layer", LayerQuadSlot::Base, [0.0, 0.0, 10.0, 10.0], 2, 2, vec![0; 4])
        .is_err());
    assert!(doc
        .set_layer_quad("missing", LayerQuadSlot::Base, [0.0, 0.0, 10.0, 10.0], 1, 1, vec![0; 4])
        .is_err());
}

#[test]
fn test_pdf_linked_gpu_quad_exact_alignment_over_background() {
    use crate::compositor::{CompositorDisplayConfig, FlattenOptions, WgpuCompositor};
    use crate::document::LayerQuadSlot;
    use crate::memory::GpuTilePool;

    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
    let adapter = match pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        power_preference: wgpu::PowerPreference::LowPower,
        compatible_surface: None,
        force_fallback_adapter: false,
        apply_limit_buckets: false,
    })) {
        Ok(a) => a,
        Err(_) => return,
    };
    let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor::default()))
        .expect("request_device failed");

    let mut doc = Document::new_blank(
        "doc-gpu-quad",
        "GPU Quad Align",
        CanvasDimensions {
            width: 893,
            height: 1263,
            dpi: 108,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        10,
    );
    let mut pdf_meta = LayerNodeMeta::new_raster("pdf-q", "PDF");
    pdf_meta.layer_type = LayerType::PdfLinked;
    doc.add_layer(pdf_meta, Some(1), false, false);

    // Solid orange base quad matching 893x1263 exact dimensions.
    let mut base = vec![0u8; 893 * 1263 * 4];
    for px in base.chunks_exact_mut(4) {
        px.copy_from_slice(&[250, 140, 20, 255]);
    }
    doc.set_layer_quad("pdf-q", LayerQuadSlot::Base, [0.0, 0.0, 893.0, 1263.0], 893, 1263, base)
        .unwrap();

    let mut comp = WgpuCompositor::new(&device, &queue, wgpu::TextureFormat::Bgra8Unorm, 893, 1263);
    let mut pool = GpuTilePool::new(&device, 64 * 1024 * 1024);
    let opts = FlattenOptions::default();
    let (fw, fh, rgba) = comp
        .render_document_flattened(&device, &queue, &mut pool, &doc, None, &opts)
        .expect("flatten failed");
    assert_eq!((fw, fh), (893, 1263));
    let px = |x: usize, y: usize| -> [u8; 4] {
        let i = (y * 893 + x) * 4;
        [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
    };
    let left_orange = (0..893).find(|&x| px(x, 600)[0] > 200 && px(x, 600)[2] < 80);
    let right_orange = (0..893).rev().find(|&x| px(x, 600)[0] > 200 && px(x, 600)[2] < 80);
    assert_eq!(left_orange, Some(0), "left edge must start at x=0, got {left_orange:?} px0={:?}", px(0, 600));
    assert_eq!(right_orange, Some(892), "right edge must end at x=892, got {right_orange:?} px892={:?}", px(892, 600));

    // Also test viewport frame at zoom=0.453, pan=(374,285) inside 748x570 (exact headless browser dims)!
    let vp_w = 748u32;
    let vp_h = 570u32;
    let vp_tex = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("vp-out"),
        size: wgpu::Extent3d { width: vp_w, height: vp_h, depth_or_array_layers: 1 },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Bgra8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let vp_view = vp_tex.create_view(&wgpu::TextureViewDescriptor::default());
    let cam = crate::types::CameraState {
        pan_x: 374.0,
        pan_y: 285.0,
        zoom: 0.453,
        rotation: 0.0,
        flip_x: false,
        flip_y: false,
    };
    let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
    let display = CompositorDisplayConfig::default();
    comp.encode_viewport_frame_with_overlays(
        &device,
        &queue,
        &mut enc,
        &mut pool,
        &doc,
        None,
        &display,
        &cam,
        vp_w,
        vp_h,
        1.0,
        &[],
        false,
        false,
        None,
        None,
        crate::compositor::InStackOverlays::default(),
        &vp_view,
    );
    let bpr = ((vp_w * 4) + 255) & !255;
    let rb = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("vp-rb"),
        size: (bpr * vp_h) as u64,
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    enc.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture: &vp_tex,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &rb,
            layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(bpr), rows_per_image: Some(vp_h) },
        },
        wgpu::Extent3d { width: vp_w, height: vp_h, depth_or_array_layers: 1 },
    );
    queue.submit(Some(enc.finish()));
    let slice = rb.slice(..);
    slice.map_async(wgpu::MapMode::Read, |_| {});
    let _ = device.poll(wgpu::PollType::wait_indefinitely());
    let data = slice.get_mapped_range().unwrap();
    let vpx = |x: usize, y: usize| -> [u8; 4] {
        let i = y * bpr as usize + x * 4;
        [data[i + 2], data[i + 1], data[i], data[i + 3]] // BGRA -> RGBA
    };
    let white_l = (0..vp_w as usize).find(|&x| vpx(x, 285)[0] > 200 && vpx(x, 285)[1] > 200 && vpx(x, 285)[2] > 200);
    let orange_l = (0..vp_w as usize).find(|&x| vpx(x, 285)[0] > 200 && vpx(x, 285)[2] < 80);
    let orange_r = (0..vp_w as usize).rev().find(|&x| vpx(x, 285)[0] > 200 && vpx(x, 285)[2] < 80);
    assert_eq!(
        white_l, None,
        "no white background strip may show beneath full-bleed PDF quad! white_l={white_l:?} orange_l={orange_l:?} orange_r={orange_r:?}"
    );
    assert_eq!(orange_l, Some(172));
    assert_eq!(orange_r, Some(575));
}
