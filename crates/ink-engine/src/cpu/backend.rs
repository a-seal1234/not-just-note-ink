//! State of the CPU compatibility backend owned by the engine thread: viewport compositor,
//! presenter, brush tips, the active CPU stroke, selection marching ants / floating preview,
//! and the brush cursor overlay.

use super::present::{CpuPresenter, PresentResult};
use super::selection::CpuSelectionOverlay;
use super::stroke::{CpuStroke, CpuTipStore};
use super::viewport::{CpuFrameStats, CpuViewParams, CpuViewportRenderer, PxRect};
use crate::collab::CpuRemoteDraftManager;
use crate::document::Document;
use crate::memory::ScratchBackend;
use crate::types::SurfaceTarget;
#[cfg(target_arch = "wasm32")]
use web_time::Instant;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;

/// Brush cursor outline drawn over the CPU frame (viewport physical pixels).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CursorOverlay {
    pub cx: f32,
    pub cy: f32,
    pub half_w: f32,
    pub half_h: f32,
    pub angle_rad: f32,
    pub square: bool,
}

pub struct CpuBackend {
    pub viewport: CpuViewportRenderer,
    pub presenter: CpuPresenter,
    pub tips: CpuTipStore,
    pub stroke: Option<CpuStroke>,
    /// Active Free Transform / Perspective session.
    pub transform: Option<super::transform::CpuTransformSession>,
    /// Selection floating pixels + animated marching ants overlay.
    pub selection: CpuSelectionOverlay,
    ants_start_instant: Instant,
    doc_w: u32,
    doc_h: u32,
    /// Canvas pixels hidden under the cursor drawn into the last frame.
    cursor_saved: Option<(PxRect, Vec<u32>)>,
    pub last_stats: CpuFrameStats,
    /// Why the CPU backend is active (diagnostics / logs).
    pub reason: String,
    pub consecutive_present_failures: u32,
    /// Collaborators' live strokes, composited per layer by `viewport`.
    pub remote_drafts: CpuRemoteDraftManager,
}

impl CpuBackend {
    pub fn new(target: &SurfaceTarget, doc_w: u32, doc_h: u32, reason: impl Into<String>) -> Self {
        let reason = reason.into();
        eprintln!("[ink-engine] CPU compatibility renderer active: {reason}");
        Self {
            viewport: CpuViewportRenderer::new(),
            presenter: CpuPresenter::new(target),
            tips: CpuTipStore::new(),
            stroke: None,
            transform: None,
            selection: CpuSelectionOverlay::new(),
            ants_start_instant: Instant::now(),
            doc_w: doc_w.max(1),
            doc_h: doc_h.max(1),
            cursor_saved: None,
            last_stats: CpuFrameStats::default(),
            reason,
            consecutive_present_failures: 0,
            remote_drafts: CpuRemoteDraftManager::new(),
        }
    }

    #[inline]
    pub fn ants_time_sec(&self) -> f32 {
        self.ants_start_instant.elapsed().as_secs_f32()
    }

    #[inline]
    pub fn should_redraw_marching_ants_idle(&self, now_ms: f64) -> bool {
        self.selection.should_redraw_ants_idle(now_ms)
    }

    #[inline]
    pub fn mark_marching_ants_rendered(&mut self, now_ms: f64) {
        self.selection.mark_ants_rendered(now_ms);
    }

    pub fn doc_size(&self) -> (u32, u32) {
        (self.doc_w, self.doc_h)
    }

    pub fn set_doc_size(&mut self, w: u32, h: u32) {
        if (w, h) != (self.doc_w, self.doc_h) {
            self.doc_w = w.max(1);
            self.doc_h = h.max(1);
            self.viewport.invalidate_view();
        }
    }

    pub fn frame_size(&self) -> (u32, u32) {
        (self.viewport.width, self.viewport.height)
    }

    /// Composites the frame (only what changed), draws the selection overlay (floating pixels +
    /// animated marching ants), and draws the cursor. Returns the stats and the rect that must be
    /// presented.
    pub fn render_frame(
        &mut self,
        doc: Option<&Document>,
        scratch: Option<&dyn ScratchBackend>,
        params: &CpuViewParams,
        cursor: Option<CursorOverlay>,
        ants_time_sec: f32,
    ) -> (CpuFrameStats, Option<PxRect>) {
        if let Some(d) = doc {
            self.set_doc_size(d.dimensions.width, d.dimensions.height);
        }
        // 1. Put back the canvas pixels the previous overlays covered (reverse draw order:
        //    cursor -> marching ants -> floating selection) so `viewport.render` sees pure document pixels.
        let mut extra: Option<PxRect> = None;
        if let Some((rect, saved)) = self.cursor_saved.take() {
            let w = self.viewport.width as usize;
            if rect.x1 <= self.viewport.width && rect.y1 <= self.viewport.height {
                let rw = rect.width() as usize;
                for (row, y) in (rect.y0..rect.y1).enumerate() {
                    let dst = y as usize * w + rect.x0 as usize;
                    self.viewport.canvas[dst..dst + rw].copy_from_slice(&saved[row * rw..(row + 1) * rw]);
                }
                extra = Some(rect);
            }
        }
        let (prev_fl_rect, prev_ants_rect) = self.selection.restore(
            &mut self.viewport.canvas,
            self.viewport.width,
            self.viewport.height,
        );

        // 2. Canvas.
        self.remote_drafts.expire_stale(Instant::now());
        let drafts = self.remote_drafts.has_active_drafts().then_some(&self.remote_drafts);
        let stats = self.viewport.render_with_drafts(doc, scratch, params, drafts);
        if stats.full_redraw {
            extra = None;
        }
        let mut dirty = PxRect::union_opt(stats.dirty, extra);

        // 3. Selection floating pixels + animated marching ants (including live Select Pen / Select Eraser strokes).
        let live_sel_stroke = self.stroke.as_ref().filter(|s| s.is_selection_stroke());
        let sel_dirty = self.selection.draw(
            &mut self.viewport.canvas,
            self.viewport.width,
            self.viewport.height,
            doc,
            live_sel_stroke,
            params,
            ants_time_sec,
            if stats.full_redraw { None } else { prev_fl_rect },
            if stats.full_redraw { None } else { prev_ants_rect },
        );
        if !stats.full_redraw {
            dirty = PxRect::union_opt(dirty, sel_dirty);
        }

        // 4. Cursor.
        if let Some(c) = cursor {
            if let Some(r) = self.draw_cursor(&c) {
                dirty = PxRect::union_opt(dirty, Some(r));
            }
        }
        if self.presenter.needs_full_frame() {
            dirty = Some(PxRect::full(self.viewport.width, self.viewport.height));
        }
        self.last_stats = stats;
        (stats, dirty)
    }

    pub fn present(&mut self, dirty: Option<PxRect>) -> PresentResult {
        let (w, h) = (self.viewport.width, self.viewport.height);
        let res = self.presenter.present(&self.viewport.canvas, w, h, dirty);
        match res {
            PresentResult::Presented | PresentResult::Skipped => self.consecutive_present_failures = 0,
            PresentResult::DeviceLost(_) | PresentResult::CompositionLost => {
                self.consecutive_present_failures = self.consecutive_present_failures.saturating_add(1);
            }
        }
        res
    }

    fn draw_cursor(&mut self, c: &CursorOverlay) -> Option<PxRect> {
        let (w, h) = (self.viewport.width, self.viewport.height);
        if w == 0 || h == 0 || !c.cx.is_finite() || !c.cy.is_finite() {
            return None;
        }
        let tiny = c.half_w.max(c.half_h) < 3.0;
        let reach = if tiny { 6.0 } else { c.half_w.max(c.half_h) + 3.0 };
        let rect = PxRect::from_f32_clamped(c.cx - reach, c.cy - reach, c.cx + reach + 1.0, c.cy + reach + 1.0, w, h);
        if rect.is_empty() {
            return None;
        }
        let stride = w as usize;
        let rw = rect.width() as usize;
        let mut saved = Vec::with_capacity(rw * rect.height() as usize);
        for y in rect.y0..rect.y1 {
            let s = y as usize * stride + rect.x0 as usize;
            saved.extend_from_slice(&self.viewport.canvas[s..s + rw]);
        }
        let (sn, cs) = (-c.angle_rad).sin_cos();
        let hw = c.half_w.max(0.5);
        let hh = c.half_h.max(0.5);
        for y in rect.y0..rect.y1 {
            let py = y as f32 + 0.5 - c.cy;
            for x in rect.x0..rect.x1 {
                let px = x as f32 + 0.5 - c.cx;
                let dist = if tiny {
                    // Small crosshair instead of an invisible ring.
                    let on_h = py.abs() < 0.5 && px.abs() <= 5.0 && px.abs() >= 1.5;
                    let on_v = px.abs() < 0.5 && py.abs() <= 5.0 && py.abs() >= 1.5;
                    if on_h || on_v {
                        0.0
                    } else {
                        let dh = if px.abs() <= 5.0 && px.abs() >= 1.5 { py.abs() - 0.5 } else { f32::MAX };
                        let dv = if py.abs() <= 5.0 && py.abs() >= 1.5 { px.abs() - 0.5 } else { f32::MAX };
                        dh.min(dv).max(0.0) + 0.5
                    }
                } else {
                    let lx = px * cs - py * sn;
                    let ly = px * sn + py * cs;
                    if c.square {
                        let r = (lx.abs() / hw).max(ly.abs() / hh);
                        (r - 1.0) * hw.min(hh)
                    } else {
                        let ux = lx / hw;
                        let uy = ly / hh;
                        let r = (ux * ux + uy * uy).sqrt();
                        let gx = ux / hw;
                        let gy = uy / hh;
                        let g = (gx * gx + gy * gy).sqrt().max(1e-5);
                        if r > 1e-5 {
                            (r - 1.0) * r / g
                        } else {
                            -hw.min(hh)
                        }
                    }
                };
                let ad = dist.abs();
                let halo = ((1.0 - ad / 2.0).clamp(0.0, 1.0)) * 0.65;
                let core = (1.0 - ad / 0.9).clamp(0.0, 1.0);
                if halo <= 0.0 && core <= 0.0 {
                    continue;
                }
                let i = y as usize * stride + x as usize;
                let p = self.viewport.canvas[i];
                let mut r = ((p >> 16) & 0xFF) as f32;
                let mut g = ((p >> 8) & 0xFF) as f32;
                let mut b = (p & 0xFF) as f32;
                r *= 1.0 - halo;
                g *= 1.0 - halo;
                b *= 1.0 - halo;
                r += (255.0 - r) * core;
                g += (255.0 - g) * core;
                b += (255.0 - b) * core;
                self.viewport.canvas[i] =
                    0xFF00_0000 | ((r as u32).min(255) << 16) | ((g as u32).min(255) << 8) | (b as u32).min(255);
            }
        }
        self.cursor_saved = Some((rect, saved));
        Some(rect)
    }

    /// Drops caches (memory trim). The next frame redraws everything.
    pub fn trim(&mut self) {
        self.viewport.clear_caches();
        self.selection.clear();
        self.cursor_saved = None;
    }
}
