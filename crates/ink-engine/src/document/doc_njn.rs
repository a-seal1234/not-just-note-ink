//! [NJN] Seam #3 — document subsystems extracted from `doc.rs`.
//!
//! Vector layer state/ops, PDF/noteink document helpers, and world-layout /
//! page helpers. Declared as a child of `crate::document::doc` via `#[path]`
//! so these impl blocks can reach private items without visibility widening.
//! Upstream `doc.rs` keeps only the `// [NJN]` mod decl + use-import.

use super::*;
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};

// [NJN] Seam #5: quad buffer types extracted from `doc.rs`.
static NEXT_QUAD_VERSION: AtomicU64 = AtomicU64::new(1);

/// Identifies one of the two transient RGBA8 texture slots for a decoupled `PdfLinked` quad.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LayerQuadSlot {
    /// Full-page low-resolution base render (~108 DPI), uploaded immediately on page open/switch.
    Base,
    /// High-resolution viewport sub-rect render uploaded after zoom/pan settles.
    Lod,
}

/// Transient RGBA8 quad buffer attached to a `LayerType::PdfLinked` layer.
/// Never serialized into `.ink`/`.noteink`, WAL, or collab packets.
#[derive(Debug, Clone)]
pub struct LayerQuadBuffer {
    /// Document-space destination rect `[x, y, width, height]`.
    pub doc_rect: [f32; 4],
    /// Pixel width of `rgba`.
    pub width: u32,
    /// Pixel height of `rgba`.
    pub height: u32,
    /// Tightly packed straight RGBA8 bytes (`width * height * 4`).
    pub rgba: Arc<[u8]>,
    /// Monotonic version counter bumped on every upload (for GPU sync & stack-cache hashing).
    pub version: u64,
}

/// Two-slot transient quad storage (`base` + optional `lod`) for a single `PdfLinked` layer.
#[derive(Debug, Clone, Default)]
pub struct LayerQuads {
    pub base: Option<LayerQuadBuffer>,
    pub lod: Option<LayerQuadBuffer>,
}

// ---- LayerQuadSlot parsing ----
impl LayerQuadSlot {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "base" => Ok(Self::Base),
            "lod" => Ok(Self::Lod),
            other => Err(format!(
                "Invalid layer quad slot '{other}' (expected 'base' or 'lod')"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Base => "base",
            Self::Lod => "lod",
        }
    }
}
// ---- LayerQuads API (PDF quad access) ----
impl LayerQuads {
    pub fn is_empty(&self) -> bool {
        self.base.is_none() && self.lod.is_none()
    }

    pub fn get(&self, slot: LayerQuadSlot) -> Option<&LayerQuadBuffer> {
        match slot {
            LayerQuadSlot::Base => self.base.as_ref(),
            LayerQuadSlot::Lod => self.lod.as_ref(),
        }
    }

    pub fn set(&mut self, slot: LayerQuadSlot, buf: LayerQuadBuffer) {
        match slot {
            LayerQuadSlot::Base => self.base = Some(buf),
            LayerQuadSlot::Lod => self.lod = Some(buf),
        }
    }

    pub fn clear(&mut self, slot: Option<LayerQuadSlot>) {
        match slot {
            Some(LayerQuadSlot::Base) => self.base = None,
            Some(LayerQuadSlot::Lod) => self.lod = None,
            None => {
                self.base = None;
                self.lod = None;
            }
        }
    }

    /// Sample straight RGBA8 at a document-space point (prefers `lod` over `base`).
    pub fn sample_doc_rgba8(&self, doc_x: f32, doc_y: f32) -> Option<[u8; 4]> {
        if let Some(lod) = &self.lod {
            if let Some(px) = sample_quad_bilinear(lod, doc_x, doc_y) {
                return Some(px);
            }
        }
        if let Some(base) = &self.base {
            return sample_quad_bilinear(base, doc_x, doc_y);
        }
        None
    }
}
pub(super) fn sample_quad_bilinear(buf: &LayerQuadBuffer, doc_x: f32, doc_y: f32) -> Option<[u8; 4]> {
    let [rx, ry, rw, rh] = buf.doc_rect;
    if rw <= 0.0 || rh <= 0.0 || buf.width == 0 || buf.height == 0 {
        return None;
    }
    if doc_x < rx || doc_y < ry || doc_x > rx + rw || doc_y > ry + rh {
        return None;
    }
    let u = ((doc_x - rx) / rw).clamp(0.0, 1.0);
    let v = ((doc_y - ry) / rh).clamp(0.0, 1.0);
    let fx = (u * buf.width as f32 - 0.5).clamp(0.0, (buf.width - 1) as f32);
    let fy = (v * buf.height as f32 - 0.5).clamp(0.0, (buf.height - 1) as f32);
    let x0 = fx.floor() as u32;
    let y0 = fy.floor() as u32;
    let x1 = (x0 + 1).min(buf.width - 1);
    let y1 = (y0 + 1).min(buf.height - 1);
    let tx = fx - x0 as f32;
    let ty = fy - y0 as f32;
    let w = buf.width as usize;
    let p = |x: u32, y: u32| -> [f32; 4] {
        let idx = ((y as usize) * w + (x as usize)) * 4;
        [
            buf.rgba[idx] as f32,
            buf.rgba[idx + 1] as f32,
            buf.rgba[idx + 2] as f32,
            buf.rgba[idx + 3] as f32,
        ]
    };
    let c00 = p(x0, y0);
    let c10 = p(x1, y0);
    let c01 = p(x0, y1);
    let c11 = p(x1, y1);
    let mut out = [0u8; 4];
    for ch in 0..4 {
        let top = c00[ch] + (c10[ch] - c00[ch]) * tx;
        let bot = c01[ch] + (c11[ch] - c01[ch]) * tx;
        out[ch] = (top + (bot - top) * ty).round().clamp(0.0, 255.0) as u8;
    }
    Some(out)
}
impl Document {
    pub fn set_layer_quad(
        &mut self,
        layer_id: &str,
        slot: LayerQuadSlot,
        doc_rect: [f32; 4],
        width: u32,
        height: u32,
        rgba: Vec<u8>,
    ) -> Result<u64, String> {
        if self.layer_index(layer_id).is_none() {
            return Err(format!("Layer not found: {layer_id}"));
        }
        if width == 0 || height == 0 {
            return Err("Quad texture dimensions must be positive".to_string());
        }
        if doc_rect.iter().any(|v| !v.is_finite()) || doc_rect[2] <= 0.0 || doc_rect[3] <= 0.0 {
            return Err(format!(
                "Invalid quad doc_rect [{}, {}, {}, {}]",
                doc_rect[0], doc_rect[1], doc_rect[2], doc_rect[3]
            ));
        }
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| "Quad buffer size overflow".to_string())?;
        if rgba.len() != expected {
            return Err(format!(
                "Quad RGBA length mismatch: expected {expected}, got {}",
                rgba.len()
            ));
        }
        let version = NEXT_QUAD_VERSION.fetch_add(1, Ordering::Relaxed);
        let entry = self.layer_quads.entry(layer_id.to_string()).or_default();
        entry.set(
            slot,
            LayerQuadBuffer {
                doc_rect,
                width,
                height,
                rgba: Arc::from(rgba),
                version,
            },
        );
        self.dirty_for_render = true;
        Ok(version)
    }

    pub fn clear_layer_quad(
        &mut self,
        layer_id: &str,
        slot: Option<LayerQuadSlot>,
    ) -> Result<(), String> {
        if self.layer_index(layer_id).is_none() {
            return Err(format!("Layer not found: {layer_id}"));
        }
        if let Some(entry) = self.layer_quads.get_mut(layer_id) {
            entry.clear(slot);
            if entry.is_empty() {
                self.layer_quads.remove(layer_id);
            }
            self.dirty_for_render = true;
        }
        Ok(())
    }

    pub fn layer_quad(&self, layer_id: &str) -> Option<&LayerQuads> {
        self.layer_quads.get(layer_id)
    }

    pub fn set_neighbor_page_slots(&mut self, slots: Vec<NeighborPageSlot>) -> Result<(), String> {
        for slot in &slots {
            if slot.page_id.is_empty() {
                return Err("Neighbor slot page_id must not be empty".to_string());
            }
            if slot.world_rect.iter().any(|v| !v.is_finite())
                || slot.world_rect[2] <= 0.0
                || slot.world_rect[3] <= 0.0
            {
                return Err(format!(
                    "Invalid neighbor world_rect [{}, {}, {}, {}]",
                    slot.world_rect[0], slot.world_rect[1], slot.world_rect[2], slot.world_rect[3]
                ));
            }
            if slot.backdrop_rgba.iter().any(|v| !v.is_finite()) {
                return Err(format!(
                    "Invalid neighbor backdrop [{}, {}, {}, {}]",
                    slot.backdrop_rgba[0], slot.backdrop_rgba[1], slot.backdrop_rgba[2],
                    slot.backdrop_rgba[3]
                ));
            }
            if !slot.opacity.is_finite() {
                return Err(format!("Invalid neighbor opacity {}", slot.opacity));
            }
        }
        self.neighbor_slots = slots;
        self.dirty_for_render = true;
        Ok(())
    }

    pub fn set_neighbor_slot_texture(
        &mut self,
        page_id: &str,
        width: u32,
        height: u32,
        rgba: Vec<u8>,
    ) -> Result<u64, String> {
        if page_id.is_empty() {
            return Err("Neighbor slot page_id must not be empty".to_string());
        }
        if rgba.is_empty() {
            self.neighbor_textures.remove(page_id);
            self.dirty_for_render = true;
            return Ok(0);
        }
        if width == 0 || height == 0 {
            return Err("Neighbor texture dimensions must be positive".to_string());
        }
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| "Neighbor buffer size overflow".to_string())?;
        if rgba.len() != expected {
            return Err(format!(
                "Neighbor RGBA length mismatch: expected {expected}, got {}",
                rgba.len()
            ));
        }
        let version = NEXT_QUAD_VERSION.fetch_add(1, Ordering::Relaxed);
        self.neighbor_textures.insert(
            page_id.to_string(),
            NeighborSlotTexture {
                width,
                height,
                rgba: Arc::from(rgba),
                version,
            },
        );
        self.dirty_for_render = true;
        Ok(version)
    }

    pub fn clear_neighbor_page_slots(&mut self) {
        if !self.neighbor_slots.is_empty() || !self.neighbor_textures.is_empty() {
            self.neighbor_slots.clear();
            self.neighbor_textures.clear();
            self.dirty_for_render = true;
        }
    }

    pub fn neighbor_slot_texture(&self, page_id: &str) -> Option<&NeighborSlotTexture> {
        self.neighbor_textures.get(page_id)
    }
}
/// Full stroke JSON snapshots in list order, with the stable `id` key the
/// history stroke-list diff uses. Unlike `vector_state_to_json_list` (summary
/// only), undo/redo can rebuild the real geometry from these.
pub(crate) fn vector_state_to_stroke_json_list(
    state: &crate::vector::VectorLayerState,
) -> Vec<serde_json::Value> {
    state
        .order
        .iter()
        .filter_map(|&n| {
            state.strokes.get(&n).map(|s| {
                let mut v = serde_json::to_value(&**s).unwrap_or_default();
                if let Some(obj) = v.as_object_mut() {
                    obj.entry("id".to_string()).or_insert_with(|| {
                        serde_json::json!(s
                            .name
                            .clone()
                            .unwrap_or_else(|| n.to_string()))
                    });
                }
                v
            })
        })
        .collect()
}

pub(crate) fn vector_state_to_json_list(state: &crate::vector::VectorLayerState) -> Vec<serde_json::Value> {
    state
        .order
        .iter()
        .filter_map(|&n| {
            state.strokes.get(&n).map(|s| {
                serde_json::json!({
                    "id": s.name.as_deref().unwrap_or(""),
                    "vecNum": n,
                })
            })
        })
        .collect()
}
pub(super) fn shift_json_xy(value: &mut serde_json::Value, dx: i32, dy: i32) {
    if let Some(obj) = value.as_object_mut() {
        for key in ["x", "y"] {
            if let Some(num) = obj.get(key).and_then(|v| v.as_f64()) {
                let off = if key == "x" { dx as f64 } else { dy as f64 };
                obj.insert(key.to_string(), serde_json::json!((num + off).round() as i64));
            }
        }
    }
}
