//! Direct Native Rust Retouch Engine (`retouch.rs`).
//!
//! Executes Clone Stamp, Heal, Dodge, Burn, Sponge (Saturate/Desaturate), Smudge
//! (with finger-painting & 8-band Kubelka-Munk pigment mixing), and Local Blur directly
//! on `Document`'s sparse tile grids with zero WebView `<canvas>` allocations, active
//! `SparseSelectionMask` clipping, `alphaLocked`, pressure sensitivity, and atomic CoW Undo!

use crate::document::{Document, LayerId};
use crate::memory::ScratchBackend;
use crate::natural_paint::pigment::mix_pigments_srgb;
use crate::tiles::{parse_hex_rgba8, CowTileDelta, RectI32, TileCoord, TileData, TileKind};
use crate::tools::fill::{composite_document_rect_rgba, CompositeLayerFilter};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RetouchKind {
    #[default]
    Smudge,
    Blur,
    Dodge,
    Burn,
    Sponge,
    CloneStamp,
    Heal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TonalRange {
    Shadows,
    #[default]
    Midtones,
    Highlights,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SpongeMode {
    #[default]
    Saturate,
    Desaturate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CloneSampleMode {
    #[default]
    Active,
    AllVisible,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetouchSettings {
    #[serde(default)]
    pub kind: RetouchKind,
    #[serde(default = "default_size")]
    pub size: f32,
    #[serde(default = "default_hardness")]
    pub hardness: f32,
    #[serde(default = "default_strength")]
    pub strength: f32,
    #[serde(default = "default_true")]
    pub use_pressure: bool,
    #[serde(default)]
    pub smudge_finger_painting: bool,
    #[serde(default = "default_fg")]
    pub fg_color: String,
    #[serde(default)]
    pub pigment_blending: bool,
    #[serde(default = "default_pigment")]
    pub pigment_strength: f32,
    #[serde(default)]
    pub tonal_range: TonalRange,
    #[serde(default = "default_true")]
    pub protect_tones: bool,
    #[serde(default)]
    pub sponge_mode: SpongeMode,
    #[serde(default = "default_true")]
    pub clone_aligned: bool,
    #[serde(default)]
    pub clone_sample_mode: CloneSampleMode,
}

fn default_size() -> f32 {
    48.0
}
fn default_hardness() -> f32 {
    0.5
}
fn default_strength() -> f32 {
    0.5
}
fn default_pigment() -> f32 {
    0.75
}
fn default_true() -> bool {
    true
}
fn default_fg() -> String {
    "#000000".to_string()
}

impl Default for RetouchSettings {
    fn default() -> Self {
        Self {
            kind: RetouchKind::Smudge,
            size: default_size(),
            hardness: default_hardness(),
            strength: default_strength(),
            use_pressure: true,
            smudge_finger_painting: false,
            fg_color: default_fg(),
            pigment_blending: false,
            pigment_strength: default_pigment(),
            tonal_range: TonalRange::Midtones,
            protect_tones: true,
            sponge_mode: SpongeMode::Saturate,
            clone_aligned: true,
            clone_sample_mode: CloneSampleMode::Active,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetouchStepParams {
    pub x: f32,
    pub y: f32,
    #[serde(default = "default_one")]
    pub pressure: f32,
    pub settings: RetouchSettings,
    #[serde(default)]
    pub clone_source: Option<[f32; 2]>,
}

fn default_one() -> f32 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetouchCommitResult {
    pub modified: bool,
    pub layer_id: LayerId,
    pub dirty_rect: RectI32,
}

/// Interactive per-stroke Retouch session retaining smudge pigment carry, clone offset,
/// and lazy CoW before-tile snapshots across pointer moves until commit.
#[derive(Debug, Default)]
pub struct RetouchSession {
    active: bool,
    /// Peers' tiles of these layers wait until the session ends.
    hold: Option<crate::collab::LayerHold>,
    doc_id: String,
    layer_id: LayerId,
    kind: RetouchKind,
    last_pos: Option<[f32; 2]>,
    /// Normalized spacing remainder carried across consecutive pointer moves (`[0.0, 1.0)`).
    spacing_phase: f32,
    has_stamped: bool,
    clone_offset: Option<[f32; 2]>,
    last_clone_source: Option<[f32; 2]>,
    /// Persistent **premultiplied** RGBA float pickup grid (`smudge_dim × smudge_dim`) carried
    /// along Smudge strokes so transparent canvas pixels never inject black into the carry buffer.
    smudge_buf: Vec<[f32; 4]>,
    smudge_dim: usize,
    before_tiles: HashMap<TileCoord, Option<Arc<TileData>>>,
    dirty_rect: RectI32,
}

impl RetouchSession {
    #[inline]
    pub fn is_active(&self) -> bool {
        self.active
    }

    pub fn begin(
        &mut self,
        doc: &Document,
        params: &RetouchStepParams,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(), String> {
        let layer_id = doc
            .active_layer_id
            .clone()
            .ok_or_else(|| "No active layer for retouch".to_string())?;
        let layer = doc
            .layer(&layer_id)
            .ok_or_else(|| format!("Layer not found: {layer_id}"))?;
        if !layer.meta.layer_type.has_tiles() || layer.meta.locked {
            return Err("Active layer is locked or non-raster".to_string());
        }

        self.active = true;
        self.hold = Some(crate::collab::LayerHold::new(&doc.id, vec![layer_id.clone()]));
        self.doc_id = doc.id.clone();
        self.layer_id = layer_id;
        self.kind = params.settings.kind;
        self.last_pos = Some([params.x, params.y]);
        self.spacing_phase = 0.0;
        self.has_stamped = false;
        self.before_tiles.clear();
        self.dirty_rect = RectI32::empty();
        self.smudge_buf.clear();
        self.smudge_dim = 0;

        if matches!(params.settings.kind, RetouchKind::CloneStamp | RetouchKind::Heal) {
            if let Some(src) = params.clone_source {
                let source_changed = self.last_clone_source != Some(src);
                if !params.settings.clone_aligned || self.clone_offset.is_none() || source_changed {
                    self.clone_offset = Some([src[0] - params.x, src[1] - params.y]);
                    self.last_clone_source = Some(src);
                }
            }
        }

        if params.settings.kind == RetouchKind::Smudge {
            let r = (params.settings.size * 0.5).clamp(2.0, 256.0).ceil() as i32;
            let dim = (r * 2 + 1) as usize;
            let rect = RectI32::new(
                params.x.round() as i32 - r,
                params.y.round() as i32 - r,
                dim as u32,
                dim as u32,
            );
            let mut pickup = vec![[0.0f32; 4]; dim * dim];
            if params.settings.smudge_finger_painting {
                let fg = parse_hex_rgba8(&params.settings.fg_color).unwrap_or([0, 0, 0, 255]);
                let fa = fg[3] as f32 / 255.0;
                let c = [
                    (fg[0] as f32 / 255.0) * fa,
                    (fg[1] as f32 / 255.0) * fa,
                    (fg[2] as f32 / 255.0) * fa,
                    fa,
                ];
                pickup.fill(c);
            } else {
                let rgba = layer.grid.read_rgba8_rect(rect, false, scratch)?;
                for (dst, px) in pickup.iter_mut().zip(rgba.as_chunks::<4>().0.iter()) {
                    let a = px[3] as f32 / 255.0;
                    *dst = [
                        (px[0] as f32 / 255.0) * a,
                        (px[1] as f32 / 255.0) * a,
                        (px[2] as f32 / 255.0) * a,
                        a,
                    ];
                }
            }
            self.smudge_buf = pickup;
            self.smudge_dim = dim;
        }
        Ok(())
    }

    /// Applies a single interpolated retouch stroke segment directly onto `Document`'s sparse tiles!
    /// Carries spacing remainder smoothly across consecutive pointer moves so dab cadence is
    /// invariant to pointer event frequency (60 Hz mouse vs 240 Hz stylus).
    pub fn apply_step(
        &mut self,
        doc: &mut Document,
        params: &RetouchStepParams,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<RectI32, String> {
        if !self.active || self.doc_id != doc.id {
            self.begin(doc, params, scratch)?;
        }

        let prev = self.last_pos.unwrap_or([params.x, params.y]);
        let dx = params.x - prev[0];
        let dy = params.y - prev[1];
        let dist = dx.hypot(dy);
        let radius = (params.settings.size * 0.5).clamp(1.5, 256.0);
        let spacing = (radius * 0.28).max(1.5);

        let mut step_dirty = RectI32::empty();

        // Always deposit the initial dab on the first event of a stroke (preserving single clicks).
        if !self.has_stamped {
            let r = self.apply_dab(doc, prev[0], prev[1], params, scratch)?;
            step_dirty = step_dirty.union(r);
            self.has_stamped = true;
            self.spacing_phase = 0.0;
        }

        if dist >= 1e-4 {
            let mut d_needed = (1.0 - self.spacing_phase.clamp(0.0, 0.9999)) * spacing;
            let max_dabs = 64usize;
            let step_dist = if dist >= d_needed {
                let est = 1.0 + ((dist - d_needed) / spacing).floor();
                if est > max_dabs as f32 {
                    (dist / max_dabs as f32).max(spacing)
                } else {
                    spacing
                }
            } else {
                spacing
            };

            let mut walked = 0.0f32;
            let mut remaining = dist;
            let mut dabs_done = 0usize;
            while remaining + 1e-4 >= d_needed && dabs_done < max_dabs {
                walked += d_needed;
                remaining = (dist - walked).max(0.0);
                let t = (walked / dist).clamp(0.0, 1.0);
                let cx = prev[0] + dx * t;
                let cy = prev[1] + dy * t;
                let r = self.apply_dab(doc, cx, cy, params, scratch)?;
                step_dirty = step_dirty.union(r);
                dabs_done += 1;
                d_needed = step_dist;
            }

            self.spacing_phase = if dabs_done == 0 {
                (self.spacing_phase + dist / spacing).clamp(0.0, 0.9999)
            } else {
                (remaining / step_dist).clamp(0.0, 0.9999)
            };
        }

        self.last_pos = Some([params.x, params.y]);
        self.dirty_rect = self.dirty_rect.union(step_dirty);
        if !step_dirty.is_empty() {
            doc.dirty_for_render = true;
        }
        Ok(step_dirty)
    }

    fn apply_dab(
        &mut self,
        doc: &mut Document,
        cx: f32,
        cy: f32,
        params: &RetouchStepParams,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<RectI32, String> {
        let doc_rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
        let radius = (params.settings.size * 0.5).clamp(1.5, 256.0);
        let ri = radius.ceil() as i32 + 1;
        let raw_rect = RectI32::new(
            cx.round() as i32 - ri,
            cy.round() as i32 - ri,
            (ri * 2 + 1) as u32,
            (ri * 2 + 1) as u32,
        );
        let work_rect = raw_rect.intersect(doc_rect);
        if work_rect.is_empty() {
            return Ok(RectI32::empty());
        }

        let w = work_rect.width as usize;
        let h = work_rect.height as usize;
        let eff_strength = (params.settings.strength.clamp(0.01, 1.0)
            * if params.settings.use_pressure {
                params.pressure.clamp(0.05, 1.0)
            } else {
                1.0
            })
        .clamp(0.01, 1.0);
        let hardness = params.settings.hardness.clamp(0.0, 1.0);

        let sel_mask = doc
            .selection
            .as_ref()
            .filter(|s| !s.is_empty())
            .map(|s| s.read_rect(work_rect));

        // Optional source patch read for Clone Stamp / Heal
        let clone_src_rgba: Option<Vec<u8>> =
            if matches!(params.settings.kind, RetouchKind::CloneStamp | RetouchKind::Heal) {
                let off = self.clone_offset.unwrap_or([0.0, 0.0]);
                let src_rect = RectI32::new(
                    work_rect.x + off[0].round() as i32,
                    work_rect.y + off[1].round() as i32,
                    work_rect.width,
                    work_rect.height,
                );
                if params.settings.clone_sample_mode == CloneSampleMode::AllVisible {
                    Some(composite_document_rect_rgba(
                        doc,
                        src_rect,
                        CompositeLayerFilter::AllVisible,
                        scratch,
                    )?)
                } else {
                    let l = doc
                        .layer(&self.layer_id)
                        .ok_or_else(|| "Retouch layer missing".to_string())?;
                    Some(l.grid.read_rgba8_rect(src_rect, false, scratch)?)
                }
            } else {
                None
            };

        let (alpha_locked, mono_thresh, mut dst) = {
            let l = doc
                .layer(&self.layer_id)
                .ok_or_else(|| "Retouch layer missing".to_string())?;
            let coords = l.grid.tile_coords_for_rect(work_rect);
            for coord in coords {
                self.before_tiles
                    .entry(coord)
                    .or_insert_with(|| l.grid.tiles.get(&coord).cloned());
            }
            (
                l.meta.alpha_locked.unwrap_or(false),
                l.meta.mono_threshold.unwrap_or(128),
                l.grid.read_rgba8_rect(work_rect, false, scratch)?,
            )
        };

        let orig = dst.clone();

        // Compute mean luminance & color ratios for Heal mode
        let (heal_mean_dst, heal_mean_src) = if params.settings.kind == RetouchKind::Heal {
            let mut md = [0.0f32; 3];
            let mut ms = [0.0f32; 3];
            let mut cnt = 0.0f32;
            if let Some(ref sbuf) = clone_src_rgba {
                for i in 0..(w * h) {
                    if orig[i * 4 + 3] > 16 && sbuf[i * 4 + 3] > 16 {
                        for c in 0..3 {
                            md[c] += orig[i * 4 + c] as f32 / 255.0;
                            ms[c] += sbuf[i * 4 + c] as f32 / 255.0;
                        }
                        cnt += 1.0;
                    }
                }
            }
            if cnt > 1.0 {
                for c in 0..3 {
                    md[c] /= cnt;
                    ms[c] /= cnt;
                }
            }
            (md, ms)
        } else {
            ([0.0; 3], [0.0; 3])
        };

        let inner = hardness * 0.85;
        for ry in 0..h {
            let py = work_rect.y as f32 + ry as f32 + 0.5;
            for rx in 0..w {
                let px = work_rect.x as f32 + rx as f32 + 0.5;
                let dist = (px - cx).hypot(py - cy);
                if dist >= radius {
                    continue;
                }
                let r_norm = dist / radius;
                let ft = ((r_norm - inner) / (1.0 - inner).max(1e-4)).clamp(0.0, 1.0);
                let falloff = 1.0 - ft * ft * (3.0 - 2.0 * ft);
                let sel_a = sel_mask
                    .as_ref()
                    .map(|m| m[ry * w + rx] as f32 / 255.0)
                    .unwrap_or(1.0);
                let weight = (falloff * eff_strength * sel_a).clamp(0.0, 1.0);
                if weight <= 1e-4 {
                    continue;
                }

                let idx = (ry * w + rx) * 4;
                let dr = orig[idx] as f32 / 255.0;
                let dg = orig[idx + 1] as f32 / 255.0;
                let db = orig[idx + 2] as f32 / 255.0;
                let da = orig[idx + 3] as f32 / 255.0;

                match params.settings.kind {
                    RetouchKind::Smudge => {
                        if self.smudge_dim > 0 {
                            let sx = ((px - cx + (self.smudge_dim as f32 * 0.5)) as i32)
                                .clamp(0, self.smudge_dim as i32 - 1)
                                as usize;
                            let sy = ((py - cy + (self.smudge_dim as f32 * 0.5)) as i32)
                                .clamp(0, self.smudge_dim as i32 - 1)
                                as usize;
                            let cell = &mut self.smudge_buf[sy * self.smudge_dim + sx];
                            let dpr = dr * da;
                            let dpg = dg * da;
                            let dpb = db * da;
                            let ca = cell[3].clamp(0.0, 1.0);

                            if alpha_locked {
                                if da > 1e-4 && ca > 1e-4 {
                                    let cr = (cell[0] / ca).clamp(0.0, 1.0);
                                    let cg = (cell[1] / ca).clamp(0.0, 1.0);
                                    let cb = (cell[2] / ca).clamp(0.0, 1.0);
                                    let eff_w = (weight * ca).clamp(0.0, 1.0);
                                    let out_rgb = if params.settings.pigment_blending {
                                        mix_pigments_srgb(
                                            [dr, dg, db],
                                            [cr, cg, cb],
                                            eff_w,
                                            params.settings.pigment_strength,
                                        )
                                    } else {
                                        [
                                            dr + (cr - dr) * eff_w,
                                            dg + (cg - dg) * eff_w,
                                            db + (cb - db) * eff_w,
                                        ]
                                    };
                                    dst[idx] = (out_rgb[0] * 255.0).round().clamp(0.0, 255.0) as u8;
                                    dst[idx + 1] =
                                        (out_rgb[1] * 255.0).round().clamp(0.0, 255.0) as u8;
                                    dst[idx + 2] =
                                        (out_rgb[2] * 255.0).round().clamp(0.0, 255.0) as u8;
                                }
                            } else {
                                // Blend in premultiplied RGBA so smudging into transparent pixels
                                // produces pure-hue semi-transparent gradients with zero black halo.
                                let out_a = (da + (ca - da) * weight).clamp(0.0, 1.0);
                                if out_a > 1e-4 {
                                    let out_rgb = if params.settings.pigment_blending {
                                        let w_dst = da * (1.0 - weight);
                                        let w_src = ca * weight;
                                        if w_dst <= 1e-5 && ca > 1e-4 {
                                            [
                                                (cell[0] / ca).clamp(0.0, 1.0),
                                                (cell[1] / ca).clamp(0.0, 1.0),
                                                (cell[2] / ca).clamp(0.0, 1.0),
                                            ]
                                        } else if w_src <= 1e-5 {
                                            [dr, dg, db]
                                        } else {
                                            let cr = (cell[0] / ca).clamp(0.0, 1.0);
                                            let cg = (cell[1] / ca).clamp(0.0, 1.0);
                                            let cb = (cell[2] / ca).clamp(0.0, 1.0);
                                            let mix_t = (w_src / out_a).clamp(0.0, 1.0);
                                            mix_pigments_srgb(
                                                [dr, dg, db],
                                                [cr, cg, cb],
                                                mix_t,
                                                params.settings.pigment_strength,
                                            )
                                        }
                                    } else {
                                        let out_pr = (dpr + (cell[0] - dpr) * weight).clamp(0.0, 1.0);
                                        let out_pg = (dpg + (cell[1] - dpg) * weight).clamp(0.0, 1.0);
                                        let out_pb = (dpb + (cell[2] - dpb) * weight).clamp(0.0, 1.0);
                                        [
                                            (out_pr / out_a).clamp(0.0, 1.0),
                                            (out_pg / out_a).clamp(0.0, 1.0),
                                            (out_pb / out_a).clamp(0.0, 1.0),
                                        ]
                                    };
                                    dst[idx] = (out_rgb[0] * 255.0).round().clamp(0.0, 255.0) as u8;
                                    dst[idx + 1] =
                                        (out_rgb[1] * 255.0).round().clamp(0.0, 255.0) as u8;
                                    dst[idx + 2] =
                                        (out_rgb[2] * 255.0).round().clamp(0.0, 255.0) as u8;
                                    dst[idx + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
                                } else {
                                    dst[idx] = 0;
                                    dst[idx + 1] = 0;
                                    dst[idx + 2] = 0;
                                    dst[idx + 3] = 0;
                                }
                            }

                            // Update carried smudge buffer in premultiplied RGBA so transparent
                            // pixels decay carried alpha without contaminating RGB with black.
                            let pickup_t = (1.0 - eff_strength * 0.75).clamp(0.08, 0.85) * falloff;
                            cell[0] += (dpr - cell[0]) * pickup_t;
                            cell[1] += (dpg - cell[1]) * pickup_t;
                            cell[2] += (dpb - cell[2]) * pickup_t;
                            cell[3] += (da - cell[3]) * pickup_t;
                        }
                    }
                    RetouchKind::Blur => {
                        let k = ((radius * 0.14).round() as i32).clamp(1, 4);
                        let mut sr = 0.0f32;
                        let mut sg = 0.0f32;
                        let mut sb = 0.0f32;
                        let mut sa = 0.0f32;
                        let mut wt = 0.0f32;
                        for oy in -k..=k {
                            let ny = (ry as i32 + oy).clamp(0, h as i32 - 1) as usize;
                            for ox in -k..=k {
                                let nx = (rx as i32 + ox).clamp(0, w as i32 - 1) as usize;
                                let o = (ny * w + nx) * 4;
                                let a = orig[o + 3] as f32 / 255.0;
                                sr += (orig[o] as f32 / 255.0) * a;
                                sg += (orig[o + 1] as f32 / 255.0) * a;
                                sb += (orig[o + 2] as f32 / 255.0) * a;
                                sa += a;
                                wt += 1.0;
                            }
                        }
                        let inv_wt = 1.0 / wt.max(1.0);
                        let bpr = sr * inv_wt;
                        let bpg = sg * inv_wt;
                        let bpb = sb * inv_wt;
                        let ba = sa * inv_wt;
                        if alpha_locked {
                            if da > 1e-4 && sa > 1e-4 {
                                let br = (sr / sa).clamp(0.0, 1.0);
                                let bg = (sg / sa).clamp(0.0, 1.0);
                                let bb = (sb / sa).clamp(0.0, 1.0);
                                dst[idx] =
                                    ((dr + (br - dr) * weight) * 255.0).round().clamp(0.0, 255.0)
                                        as u8;
                                dst[idx + 1] =
                                    ((dg + (bg - dg) * weight) * 255.0).round().clamp(0.0, 255.0)
                                        as u8;
                                dst[idx + 2] =
                                    ((db + (bb - db) * weight) * 255.0).round().clamp(0.0, 255.0)
                                        as u8;
                            }
                        } else {
                            let dpr = dr * da;
                            let dpg = dg * da;
                            let dpb = db * da;
                            let out_a = (da + (ba - da) * weight).clamp(0.0, 1.0);
                            if out_a > 1e-4 {
                                let out_pr = (dpr + (bpr - dpr) * weight).clamp(0.0, 1.0);
                                let out_pg = (dpg + (bpg - dpg) * weight).clamp(0.0, 1.0);
                                let out_pb = (dpb + (bpb - dpb) * weight).clamp(0.0, 1.0);
                                dst[idx] = ((out_pr / out_a) * 255.0).round().clamp(0.0, 255.0) as u8;
                                dst[idx + 1] =
                                    ((out_pg / out_a) * 255.0).round().clamp(0.0, 255.0) as u8;
                                dst[idx + 2] =
                                    ((out_pb / out_a) * 255.0).round().clamp(0.0, 255.0) as u8;
                                dst[idx + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
                            } else {
                                dst[idx] = 0;
                                dst[idx + 1] = 0;
                                dst[idx + 2] = 0;
                                dst[idx + 3] = 0;
                            }
                        }
                    }
                    RetouchKind::Dodge | RetouchKind::Burn => {
                        if da <= 1e-4 {
                            continue;
                        }
                        let lum = (dr * 0.299 + dg * 0.587 + db * 0.114).clamp(0.0, 1.0);
                        let range_w = match params.settings.tonal_range {
                            TonalRange::Shadows => (1.0 - lum).powf(1.4),
                            TonalRange::Midtones => 1.0 - (lum * 2.0 - 1.0).abs() * 0.65,
                            TonalRange::Highlights => lum.powf(1.4),
                        };
                        let amt = weight * range_w * 0.35;
                        let is_dodge = params.settings.kind == RetouchKind::Dodge;
                        let (nr, ng, nb) = if is_dodge {
                            if params.settings.protect_tones {
                                let factor = 1.0 + amt * 1.3;
                                (
                                    (dr * factor + amt * 0.08).min(1.0),
                                    (dg * factor + amt * 0.08).min(1.0),
                                    (db * factor + amt * 0.08).min(1.0),
                                )
                            } else {
                                (
                                    (dr + (1.0 - dr) * amt).min(1.0),
                                    (dg + (1.0 - dg) * amt).min(1.0),
                                    (db + (1.0 - db) * amt).min(1.0),
                                )
                            }
                        } else {
                            let factor = (1.0 - amt * 0.85).max(0.0);
                            (dr * factor, dg * factor, db * factor)
                        };
                        dst[idx] = (nr * 255.0).round().clamp(0.0, 255.0) as u8;
                        dst[idx + 1] = (ng * 255.0).round().clamp(0.0, 255.0) as u8;
                        dst[idx + 2] = (nb * 255.0).round().clamp(0.0, 255.0) as u8;
                    }
                    RetouchKind::Sponge => {
                        if da <= 1e-4 {
                            continue;
                        }
                        let lum = dr * 0.299 + dg * 0.587 + db * 0.114;
                        let sat_scale = match params.settings.sponge_mode {
                            SpongeMode::Saturate => 1.0 + weight * 0.55,
                            SpongeMode::Desaturate => (1.0 - weight * 0.55).max(0.0),
                        };
                        let nr = (lum + (dr - lum) * sat_scale).clamp(0.0, 1.0);
                        let ng = (lum + (dg - lum) * sat_scale).clamp(0.0, 1.0);
                        let nb = (lum + (db - lum) * sat_scale).clamp(0.0, 1.0);
                        dst[idx] = (nr * 255.0).round().clamp(0.0, 255.0) as u8;
                        dst[idx + 1] = (ng * 255.0).round().clamp(0.0, 255.0) as u8;
                        dst[idx + 2] = (nb * 255.0).round().clamp(0.0, 255.0) as u8;
                    }
                    RetouchKind::CloneStamp | RetouchKind::Heal => {
                        if let Some(ref sbuf) = clone_src_rgba {
                            let mut sr = sbuf[idx] as f32 / 255.0;
                            let mut sg = sbuf[idx + 1] as f32 / 255.0;
                            let mut sb = sbuf[idx + 2] as f32 / 255.0;
                            let sa = sbuf[idx + 3] as f32 / 255.0;
                            if sa <= 1e-4 {
                                continue;
                            }
                            if params.settings.kind == RetouchKind::Heal {
                                // Match destination local luminance/color balance while transferring source texture!
                                sr = (sr + (heal_mean_dst[0] - heal_mean_src[0])).clamp(0.0, 1.0);
                                sg = (sg + (heal_mean_dst[1] - heal_mean_src[1])).clamp(0.0, 1.0);
                                sb = (sb + (heal_mean_dst[2] - heal_mean_src[2])).clamp(0.0, 1.0);
                            }
                            let eff_a = (sa * weight).clamp(0.0, 1.0);
                            if alpha_locked {
                                if da <= 1e-4 {
                                    continue;
                                }
                                dst[idx] = ((dr + (sr - dr) * eff_a) * 255.0).round().clamp(0.0, 255.0) as u8;
                                dst[idx + 1] = ((dg + (sg - dg) * eff_a) * 255.0).round().clamp(0.0, 255.0) as u8;
                                dst[idx + 2] = ((db + (sb - db) * eff_a) * 255.0).round().clamp(0.0, 255.0) as u8;
                            } else {
                                let out_a = eff_a + da * (1.0 - eff_a);
                                if out_a > 1e-5 {
                                    let nr = (sr * eff_a + dr * da * (1.0 - eff_a)) / out_a;
                                    let ng = (sg * eff_a + dg * da * (1.0 - eff_a)) / out_a;
                                    let nb = (sb * eff_a + db * da * (1.0 - eff_a)) / out_a;
                                    dst[idx] = (nr * 255.0).round().clamp(0.0, 255.0) as u8;
                                    dst[idx + 1] = (ng * 255.0).round().clamp(0.0, 255.0) as u8;
                                    dst[idx + 2] = (nb * 255.0).round().clamp(0.0, 255.0) as u8;
                                    dst[idx + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some(layer_mut) = doc.layer_mut(&self.layer_id) {
            layer_mut
                .grid
                .write_rgba8_rect(&dst, work_rect, mono_thresh, scratch)?;
        }
        Ok(work_rect)
    }

    pub fn commit(&mut self, doc: &mut Document) -> RetouchCommitResult {
        if !self.active || self.doc_id != doc.id {
            self.active = false;
            self.hold = None;
            self.hold = None;
            return RetouchCommitResult {
                modified: false,
                layer_id: String::new(),
                dirty_rect: RectI32::empty(),
            };
        }
        let layer_id = self.layer_id.clone();
        let dirty_rect = self.dirty_rect;
        let mut deltas = Vec::new();
        if let Some(layer) = doc.layer(&layer_id) {
            for (&coord, before) in &self.before_tiles {
                let after = layer.grid.tiles.get(&coord).cloned();
                let same = match (before, &after) {
                    (None, None) => true,
                    (Some(a), Some(b)) => Arc::ptr_eq(a, b) || a.version == b.version,
                    _ => false,
                };
                if !same {
                    deltas.push(CowTileDelta {
                        layer_id: layer_id.clone(),
                        coord,
                        kind: TileKind::Raster,
                        before: before.clone(),
                        after,
                        remote_epoch: layer.grid.remote_epochs.get(&coord).copied().unwrap_or(0),
                    });
                }
            }
        }
        let modified = !deltas.is_empty();
        if modified {
            let label = match self.kind {
                RetouchKind::Smudge => "Smudge",
                RetouchKind::Blur => "Blur Brush",
                RetouchKind::Dodge => "Dodge",
                RetouchKind::Burn => "Burn",
                RetouchKind::Sponge => "Sponge",
                RetouchKind::CloneStamp => "Clone Stamp",
                RetouchKind::Heal => "Healing Brush",
            };
            doc.record_stroke_deltas(&layer_id, "retouch", label, deltas, None, None);
        }

        self.active = false;
        self.hold = None;
        self.hold = None;
        self.before_tiles.clear();
        self.last_pos = None;
        self.spacing_phase = 0.0;
        self.has_stamped = false;
        self.smudge_buf.clear();
        self.dirty_rect = RectI32::empty();
        RetouchCommitResult {
            modified,
            layer_id,
            dirty_rect,
        }
    }

    pub fn cancel(&mut self, doc: Option<&mut Document>) {
        if let Some(d) = doc {
            if self.active && self.doc_id == d.id {
                if let Some(layer) = d.layer_mut(&self.layer_id) {
                    for (&coord, before) in &self.before_tiles {
                        match before {
                            Some(t) => {
                                layer.grid.tiles.insert(coord, Arc::clone(t));
                            }
                            None => {
                                layer.grid.tiles.remove(&coord);
                            }
                        }
                    }
                    layer.grid.mark_all_lods_dirty();
                    layer.grid.bump_version();
                    d.dirty_for_render = true;
                }
            }
        }
        self.active = false;
        self.hold = None;
        self.hold = None;
        self.before_tiles.clear();
        self.last_pos = None;
        self.spacing_phase = 0.0;
        self.has_stamped = false;
        self.smudge_buf.clear();
        self.dirty_rect = RectI32::empty();
    }
}
