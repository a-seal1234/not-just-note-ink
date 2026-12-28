//! CPU compatibility mode of the engine thread (see [`crate::cpu`]).
//!
//! The engine keeps one `EngineThreadState`: input, navigation, the stroke pipeline, documents
//! and history are shared with the DX12 path. In CPU mode the renderer slot is empty and
//! `cpu: Some(CpuBackend)` composites, paints and presents instead. This file holds every
//! CPU-specific branch so `engine.rs` only needs small hooks.

use super::*;
use crate::cpu::backend::{CpuBackend, CursorOverlay};
use crate::cpu::present::PresentResult;
use crate::cpu::stroke::{CpuStroke, CpuStrokeTarget};
use crate::cpu::transform::CpuTransformSession;
use crate::cpu::viewport::{visible_doc_rect, CpuViewParams, SampleQuality};
use crate::cpu::{CPU_ADAPTER_NAME, CPU_BACKEND_LABEL};
use crate::tiles::allocate_tile_version;

#[cfg(not(target_os = "linux"))]
const CPU_COMPOSITION_LABEL: &str = "DirectComposition (CPU compatibility renderer)";
#[cfg(target_os = "linux")]
const CPU_COMPOSITION_LABEL: &str = "Linux (CPU compatibility renderer)";
/// Reply for Liquify in CPU mode; the UI matches "CPU compatibility mode" to show a notice.
pub(crate) const LIQUIFY_NOT_IN_CPU_MODE: &str =
    "Liquify needs the GPU renderer; it is not available in CPU compatibility mode";
/// Per-call time budget for re-baking transformed tiles in view (keeps dragging responsive).
const TRANSFORM_BAKE_BUDGET: std::time::Duration = std::time::Duration::from_millis(30);

impl EngineCore {
    #[inline]
    pub(super) fn is_cpu_mode(&self) -> bool {
        self.cpu.is_some()
    }

    /// Document size of whichever backend is active.
    pub(super) fn backend_doc_size(&self) -> (u32, u32) {
        match self.cpu.as_ref() {
            Some(cpu) => cpu.doc_size(),
            None => self.renderer.doc_size(),
        }
    }

    /// `(tip_count, aspect)` for the dab emitter from the active backend's tip cache.
    pub(super) fn brush_tip_metrics(&mut self, brush: &NativeBrushConfig) -> (usize, f32) {
        match self.cpu.as_mut() {
            Some(cpu) => cpu.tips.metrics(brush),
            None => self.renderer.resolve_brush_tip_metrics(brush),
        }
    }

    pub(super) fn cpu_present_mode_label(&self) -> String {
        match self.cpu.as_ref() {
            Some(cpu) => format!("CPU raster → {}", cpu.presenter.describe()),
            None => String::new(),
        }
    }

    /// Full diagnostics snapshot while the CPU backend runs.
    pub(super) fn cpu_diagnostics(&self, is_idle: bool) -> EngineDiagnostics {
        let (dw, dh) = self.backend_doc_size();
        let (sw, sh) = self.cpu.as_ref().map(|c| c.frame_size()).unwrap_or((0, 0));
        let cache = self.cpu.as_ref().map(|c| c.viewport.cache_bytes() as u64).unwrap_or(0);
        EngineDiagnostics {
            ready: true,
            adapter_name: CPU_ADAPTER_NAME.to_string(),
            backend: CPU_BACKEND_LABEL.to_string(),
            present_mode: self.cpu_present_mode_label(),
            fps: if self.total_frames == 0 { 0.0 } else { self.measured_fps },
            frame_time_ms: self.ema_frame_time_ms,
            input_to_present_ms: self.ema_input_latency_ms,
            swapchain_width: sw,
            swapchain_height: sh,
            doc_width: dw,
            doc_height: dh,
            active_stroke_dabs: self.active_stroke_dabs,
            total_frames_rendered: self.total_frames,
            device_lost_recoveries: self.device_lost_recoveries,
            max_frame_latency: 1,
            composition_mode: CPU_COMPOSITION_LABEL.to_string(),
            is_idle,
            total_allocated_vram_bytes: cache,
            sync_readback_ms: self.ema_sync_readback_ms,
            dropped_events: self.dropped_events.load(Ordering::Relaxed),
            last_device_lost_reason: self.last_device_lost_reason.clone(),
            ..Default::default()
        }
    }

    /// Replaces the DX12 renderer with the CPU backend (no hardware DX12, repeated device
    /// losses or failed rebuilds). The document, history and input state stay untouched.
    pub(super) fn switch_to_cpu_backend(&mut self, target: SurfaceTarget, doc_w: u32, doc_h: u32, reason: String) {
        eprintln!("[ink-engine] Switching to the CPU compatibility renderer: {reason}");
        self.cancel_active_stroke();
        self.renderer.0 = None;
        self.pending_recovery = None;
        self.pending_recovery_brush_cache = None;
        self.pending_vram_budget = None;
        self.inside_acquired_frame = false;
        self.gpu_preferences.force_cpu_renderer = true;
        self.consecutive_failed_rebuilds = 0;
        self.consecutive_zero_frame_recoveries = 0;
        self.recent_device_lost_ms.clear();
        let doc_size = {
            let mgr = self.documents.read();
            mgr.active_document()
                .map(|d| (d.dimensions.width, d.dimensions.height))
                .unwrap_or((doc_w, doc_h))
        };
        self.cpu = Some(Box::new(CpuBackend::new(&target, doc_size.0, doc_size.1, reason)));
        set_render_thread_priority_for_adapter(true);
        self.device_lost_recoveries = self.device_lost_recoveries.saturating_add(1);
        *self.shared_pool_stats.write() = GpuPoolStats::default();
        let diag = self.cpu_diagnostics(false);
        if let Ok(mut g) = self.shared_diag.lock() {
            *g = diag.clone();
        }
        self.pending_doc_sync = true;
        self.viewport_commit_pending = true;
        self.dirty = true;
        // The UI drops its uploaded-texture cache on this event and re-sends brush tips.
        self.send_reliable_event(EngineEvent::DeviceRecovered);
        self.send_throttled_event(EngineEvent::Diagnostics(diag));
    }

    /// A render-loop panic or presenter failure while already in CPU mode: start the frame
    /// from scratch (fresh caches, full upload) instead of rebuilding a GPU device.
    pub(super) fn cpu_recover_after_fault(&mut self) {
        self.pending_loss_panic = None;
        self.inside_acquired_frame = false;
        self.cancel_active_stroke();
        if let Some(cpu) = self.cpu.as_mut() {
            cpu.trim();
            cpu.presenter.recover_visual();
        }
        self.viewport_commit_pending = true;
        self.dirty = true;
    }

    // -----------------------------------------------------------------------------------------
    // Commands
    // -----------------------------------------------------------------------------------------

    /// Handles every command that touches the DX12 renderer. Returns the command back when it
    /// is backend-independent and the shared handler in `drain_commands` should run it.
    pub(super) fn cpu_intercept_command(&mut self, cmd: EngineCommand) -> Option<EngineCommand> {
        match cmd {
            EngineCommand::SetDocumentSize {
                width,
                height,
                show_checkerboard,
            } => {
                self.show_checkerboard = show_checkerboard;
                self.display_config.show_checkerboard = show_checkerboard;
                self.cancel_active_stroke();
                let has_active_doc = self.documents.read().active_document().is_some();
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.viewport.invalidate_view();
                    if !has_active_doc {
                        cpu.set_doc_size(width, height);
                    }
                }
                if has_active_doc {
                    self.pending_doc_sync = true;
                }
                self.active_stroke_dabs = 0;
                self.dirty = true;
            }
            EngineCommand::InvalidateCompositorCache => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.viewport.clear_caches();
                }
                self.dirty = true;
            }
            EngineCommand::InvalidateDocument(_doc_id) => {
                let no_active_docs = self.documents.read().active_document().is_none();
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.viewport.clear_caches();
                }
                if no_active_docs {
                    self.has_selection_cache.store(false, Ordering::Release);
                }
                self.dirty = true;
            }
            EngineCommand::SetCursorShape(shape) => {
                self.cursor_shape = shape;
                self.reset_cursor_rotation(true);
                self.dirty = true;
            }
            EngineCommand::CleanDirtyBrush(_) => {}
            EngineCommand::SetStabilizerMode {
                mode,
                pull_string_radius_px,
            } => {
                let r = pull_string_radius_px.max(0.0);
                self.full_brush.stabilizer_mode = mode;
                self.full_brush.pull_string_radius = r;
                self.stroke_pipeline.set_stabilizer_mode(mode, r);
                self.dirty = true;
            }
            EngineCommand::SetCursorProOptions(opts) => {
                self.cursor_pro_options = opts;
                self.dirty = true;
            }
            EngineCommand::UploadBrushTexture {
                hash,
                kind,
                is_png,
                width,
                height,
                data,
            } => {
                if let Some(cpu) = self.cpu.as_mut() {
                    if let Err(err) = cpu.tips.upload(hash, kind, is_png, width, height, data) {
                        eprintln!("[ink-engine] CPU upload_brush_texture failed: {err}");
                    }
                    let evicted = cpu.tips.drain_evicted();
                    if !evicted.is_empty() {
                        self.send_reliable_event(EngineEvent::BrushTexturesEvicted(evicted));
                    }
                }
            }
            EngineCommand::SetVisible(vis) => {
                if self.visible != vis {
                    self.visible = vis;
                    if !vis {
                        if self.is_any_stroke_active() {
                            self.finish_and_commit_gpu_stroke(clock::now_ms());
                        }
                        self.navigator.cancel();
                        self.stylus_nav_backend = 0;
                        self.cursor_local_phys = None;
                        self.newest_input_timestamp_ms = 0.0;
                        self.cpu_commit_composition_now();
                        self.viewport_commit_pending = false;
                        if let Some(cpu) = self.cpu.as_mut() {
                            cpu.trim();
                        }
                    } else {
                        self.viewport_commit_pending = true;
                        self.dirty = true;
                    }
                } else if vis {
                    self.viewport_commit_pending = true;
                    self.dirty = true;
                } else {
                    self.cpu_commit_composition_now();
                    self.viewport_commit_pending = false;
                }
            }
            EngineCommand::ClearCanvas => {
                self.cancel_active_stroke();
                self.active_stroke_dabs = 0;
                let cleared_info = {
                    let mut mgr = self.documents.write();
                    if let Some(doc) = mgr.active_document_mut() {
                        if let Some(aid) = doc.active_layer_id.clone() {
                            let _ = doc.clear_layer(&aid, true);
                        }
                        Some((doc.id.clone(), doc.history.snapshot()))
                    } else {
                        None
                    }
                };
                if let Some((doc_id, history)) = cleared_info {
                    self.pending_doc_sync = true;
                    self.refresh_has_selection_cache();
                    self.send_reliable_event(EngineEvent::HistoryChanged { doc_id, history });
                }
                self.dirty = true;
            }
            EngineCommand::SetVramBudget(_) => {
                self.pending_vram_budget = None;
            }
            EngineCommand::FlushGpuPool => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.trim();
                }
                self.dirty = true;
            }
            EngineCommand::NotifySurfaceInvalidated => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.viewport.invalidate_view();
                    cpu.presenter.mark_commit_pending();
                }
                self.viewport_commit_pending = true;
                self.dirty = true;
                self.send_reliable_event(EngineEvent::ViewportInvalidated);
            }
            EngineCommand::LiquifyBegin { reply, .. } => {
                let _ = reply.send(Err(LIQUIFY_NOT_IN_CPU_MODE.to_string()));
            }
            EngineCommand::LiquifyStep { reply, .. } => {
                let _ = reply.send(Err(LIQUIFY_NOT_IN_CPU_MODE.to_string()));
            }
            EngineCommand::LiquifyCommit { reply } => {
                let _ = reply.send(Err(LIQUIFY_NOT_IN_CPU_MODE.to_string()));
            }
            EngineCommand::LiquifyCancel => {}
            EngineCommand::TransformBegin {
                mode,
                layer_ids,
                ignore_selection,
                reply,
            } => {
                let res = self.cpu_transform_begin(mode, layer_ids.as_deref(), ignore_selection);
                self.dirty = true;
                let _ = reply.send(res);
            }
            EngineCommand::TransformUpdate { payload, reply } => {
                let res = match self.cpu.as_mut().and_then(|c| c.transform.as_mut()) {
                    Some(session) => session.update(payload),
                    None => Err("No active transform session".to_string()),
                };
                if res.is_ok() {
                    let deadline = Instant::now() + TRANSFORM_BAKE_BUDGET;
                    self.cpu_bake_visible_transform(deadline);
                }
                self.dirty = true;
                let _ = reply.send(res);
            }
            EngineCommand::TransformSwitchMode { next_mode, reply } => {
                let res = {
                    let mut mgr = self.documents.write();
                    let scratch = Arc::clone(mgr.scratch_backend());
                    match (self.cpu.as_mut().and_then(|c| c.transform.as_mut()), mgr.active_document_mut()) {
                        (Some(session), Some(doc)) => {
                            session.switch_mode(doc, Some(scratch.as_ref()), next_mode)
                        }
                        (None, _) => Err("No active transform session".to_string()),
                        (_, None) => Err("No active document".to_string()),
                    }
                };
                self.dirty = true;
                let _ = reply.send(res);
            }
            EngineCommand::TransformCommit { reply } => {
                let res = {
                    let session = self.cpu.as_mut().and_then(|c| c.transform.take());
                    let mut mgr = self.documents.write();
                    let scratch = Arc::clone(mgr.scratch_backend());
                    match (session, mgr.active_document_mut()) {
                        (Some(session), Some(doc)) => session.commit(doc, Some(scratch.as_ref())),
                        (None, _) => Err("No active transform session".to_string()),
                        (Some(_), None) => Err("No active document".to_string()),
                    }
                };
                if res.is_ok() {
                    self.pending_doc_sync = true;
                }
                self.dirty = true;
                let _ = reply.send(res);
            }
            EngineCommand::TransformCancel => {
                if let Some(session) = self.cpu.as_mut().and_then(|c| c.transform.take()) {
                    let mut mgr = self.documents.write();
                    session.cancel(mgr.active_document_mut());
                }
                self.pending_doc_sync = true;
                self.dirty = true;
            }
            EngineCommand::SetToolPreviewRgba8 { .. } | EngineCommand::ClearToolPreview => {}
            EngineCommand::RemoteStrokeStart(params) => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.remote_drafts.start_stroke(params);
                }
                self.dirty = true;
            }
            EngineCommand::RemoteStrokeChunk {
                peer_id,
                stroke_id,
                points,
            } => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.remote_drafts.push_chunk(&peer_id, &stroke_id, &points);
                }
                self.dirty = true;
            }
            EngineCommand::RemoteStrokeFinish { peer_id, stroke_id } => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.remote_drafts.finish_stroke(&peer_id, &stroke_id);
                }
            }
            EngineCommand::RemoteStrokeDispose { peer_id, stroke_id } => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.remote_drafts.dispose_stroke(&peer_id, &stroke_id);
                }
                self.dirty = true;
            }
            EngineCommand::RemotePeerDispose { peer_id } => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.remote_drafts.dispose_peer(&peer_id);
                }
                self.dirty = true;
            }
            EngineCommand::RemoteStrokesHandoff { strokes } => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.remote_drafts.hand_off(&strokes);
                }
                self.pending_doc_sync = true;
                self.dirty = true;
            }
            EngineCommand::RemoteLayerDispose { layer_id } => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.remote_drafts.dispose_layer(&layer_id);
                }
                self.dirty = true;
            }
            EngineCommand::RemoteDraftsClear => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.remote_drafts.clear_all();
                }
                self.dirty = true;
            }
            // The CPU frame is always current: hand over a copy of the last one.
            #[cfg(target_os = "linux")]
            EngineCommand::CaptureViewportFrame { reply } => {
                let res = match self.cpu.as_ref() {
                    Some(cpu) if self.visible => cpu_frame_to_bgra(&cpu.viewport.canvas, cpu.frame_size()),
                    Some(_) => Err("The canvas is not visible".to_string()),
                    None => Err("The canvas renderer is not ready".to_string()),
                };
                let _ = reply.send(res);
            }
            other => return Some(other),
        }
        None
    }

    fn cpu_transform_begin(
        &mut self,
        mode: crate::tools::TransformMode,
        layer_ids: Option<&[String]>,
        ignore_selection: bool,
    ) -> Result<crate::tools::TransformSessionSnapshot, String> {
        let Some(cpu) = self.cpu.as_mut() else {
            return Err("CPU backend is not active".to_string());
        };
        // A leftover session is rolled back first, so the new one snapshots original pixels
        // (the UI cancels before starting again; this only guards against a lost cancel).
        if let Some(old) = cpu.transform.take() {
            let mut mgr = self.documents.write();
            old.cancel(mgr.active_document_mut());
        }
        let session = {
            let mgr = self.documents.read();
            let scratch = Arc::clone(mgr.scratch_backend());
            let doc = mgr.active_document().ok_or_else(|| "No active document".to_string())?;
            CpuTransformSession::begin_with_options(
                doc,
                mode,
                layer_ids,
                ignore_selection,
                Some(scratch.as_ref()),
            )?
        };
        let snap = session.snapshot();
        if let Some(cpu) = self.cpu.as_mut() {
            cpu.transform = Some(session);
        }
        self.pending_doc_sync = true;
        Ok(snap)
    }

    /// View parameters of the next CPU frame.
    fn cpu_view_params(&self) -> CpuViewParams {
        let is_navigating = self.navigator.is_active();
        let quality = if is_navigating || self.camera_settle_warmup_deadline_ms.is_some() {
            SampleQuality::Fast
        } else {
            SampleQuality::Smooth
        };
        let m = self.matte_color;
        let to_u8 = |v: f32| (v.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        CpuViewParams {
            camera: self.camera,
            width_px: self.viewport.width_px,
            height_px: self.viewport.height_px,
            dpr: self.viewport.safe_dpr(),
            show_checkerboard: self.show_checkerboard,
            matte_rgb: [to_u8(m[0]), to_u8(m[1]), to_u8(m[2])],
            quality,
        }
    }

    /// Re-bakes transformed tiles in view until `deadline`. Returns `true` while some remain.
    fn cpu_bake_visible_transform(&mut self, deadline: Instant) -> bool {
        let has_stale = self
            .cpu
            .as_ref()
            .and_then(|c| c.transform.as_ref())
            .is_some_and(|s| s.has_stale());
        if !has_stale {
            return false;
        }
        let params = self.cpu_view_params();
        let Some(cpu) = self.cpu.as_mut() else {
            return false;
        };
        let (dw, dh) = cpu.doc_size();
        let Some(session) = cpu.transform.as_mut().filter(|s| s.has_stale()) else {
            return false;
        };
        let visible = visible_doc_rect(&params, dw, dh);
        let mut mgr = self.documents.write();
        let scratch = Arc::clone(mgr.scratch_backend());
        match mgr.active_document_mut() {
            Some(doc) if doc.id == session.doc_id() => {
                session.bake(doc, Some(scratch.as_ref()), Some(visible), Some(deadline))
            }
            _ => false,
        }
    }

    fn cpu_commit_composition_now(&mut self) {
        if let Some(cpu) = self.cpu.as_mut() {
            if !cpu.presenter.commit_now() {
                cpu.presenter.recover_visual();
                self.dirty = true;
            }
        }
    }

    /// `sync_active_document_if_needed` for the CPU backend.
    pub(super) fn cpu_sync_active_document(&mut self) {
        let mgr = self.documents.read();
        if let Some(doc) = mgr.active_document() {
            let has_sel = doc.selection.as_ref().is_some_and(|s| !s.is_empty());
            self.has_selection_cache.store(has_sel, Ordering::Release);
            if let Some(cpu) = self.cpu.as_mut() {
                cpu.set_doc_size(doc.dimensions.width, doc.dimensions.height);
            }
            self.dirty = true;
        } else {
            self.has_selection_cache.store(false, Ordering::Release);
            drop(mgr);
            if let Some(cpu) = self.cpu.as_mut() {
                cpu.trim();
            }
            self.dirty = true;
        }
    }

    // -----------------------------------------------------------------------------------------
    // Offscreen renders (export, thumbnails, brush previews)
    // -----------------------------------------------------------------------------------------

    pub(super) fn cpu_execute_readback_command(&mut self, cmd: EngineCommand) {
        match cmd {
            EngineCommand::RenderDocumentFlattened {
                doc_id,
                options,
                reply,
            } => {
                let snap = {
                    let mgr = self.documents.read();
                    let scratch = Arc::clone(mgr.scratch_backend());
                    let doc = match doc_id.as_deref() {
                        Some(id) => mgr.get_document(id),
                        None => mgr.active_document(),
                    };
                    doc.map(|d| (d.clone_cow_snapshot_for_tool(), scratch))
                };
                let res = match snap {
                    Some((mut doc, scratch)) => doc
                        .settle_snapshot_for_saving(Some(scratch.as_ref()))
                        .and_then(|()| cpu_flatten_document(&doc, Some(scratch.as_ref()), &options)),
                    None => Err("No active document available for flatten".to_string()),
                };
                let _ = reply.send(res);
            }
            EngineCommand::RenderSnapshotFlattened { reply, .. } => {
                let _ = reply.send(Err(
                    "This needs a supported graphics card: the compatibility renderer cannot draw comic panels and adjustment layers"
                        .to_string(),
                ));
            }
            EngineCommand::RenderLayerThumbnail {
                doc_id,
                layer_id,
                max_dim,
                reply,
            } => {
                let res = {
                    let mgr = self.documents.read();
                    let scratch = Arc::clone(mgr.scratch_backend());
                    let doc = match doc_id.as_deref() {
                        Some(id) => mgr.get_document(id),
                        None => mgr.active_document(),
                    };
                    match doc.and_then(|d| d.layer(&layer_id).map(|l| (d, l))) {
                        Some((d, l)) => crate::io::compositor_cpu::render_layer_thumbnail_rgba(
                            l,
                            d.dimensions.width,
                            d.dimensions.height,
                            max_dim.max(1),
                            max_dim.max(1),
                            Some(scratch.as_ref()),
                        ),
                        None => Err("Layer not found for thumbnail".to_string()),
                    }
                };
                let _ = reply.send(res);
            }
            EngineCommand::RenderBrushPreview {
                brush,
                width,
                height,
                reply,
            } => {
                let res = match self.cpu.as_mut() {
                    Some(cpu) => Ok(crate::cpu::preview::render_brush_preview_rgba8(
                        &mut cpu.tips,
                        &brush,
                        width,
                        height,
                    )),
                    None => Err("CPU backend missing".to_string()),
                };
                let _ = reply.send(res);
            }
            EngineCommand::RenderScratchpadPreview {
                brush,
                strokes,
                width,
                height,
                reply,
            } => {
                let curve = self.global_pressure_curve.clone();
                let lut = self.global_pressure_lut.clone();
                let res = match self.cpu.as_mut() {
                    Some(cpu) => Ok(crate::cpu::preview::render_scratchpad_preview_rgba8(
                        &mut cpu.tips,
                        &brush,
                        &strokes,
                        width,
                        height,
                        &curve,
                        lut.as_ref(),
                    )),
                    None => Err("CPU backend missing".to_string()),
                };
                let _ = reply.send(res);
            }
            _ => {}
        }
    }

    // -----------------------------------------------------------------------------------------
    // Strokes
    // -----------------------------------------------------------------------------------------

    /// Creates the CPU stroke accumulator for a new stroke (called from `begin_native_gpu_stroke`).
    #[allow(clippy::too_many_arguments)]
    pub(super) fn cpu_begin_stroke(
        &mut self,
        doc_id: &str,
        layer_id: &str,
        doc_w: u32,
        doc_h: u32,
        mono_layer: bool,
        is_mask_stroke: bool,
        is_selection_stroke: bool,
        is_selection_erase: bool,
        brush: &NativeBrushConfig,
    ) {
        if let Some(layer) = self
            .documents
            .write()
            .get_document_mut(doc_id)
            .and_then(|d| d.layer_mut(layer_id))
        {
            layer.grid.live_clean.clear();
            layer.grid.live_clean_mask.clear();
        }
        let (alpha_locked, selection, mask_default) = {
            let mgr = self.documents.read();
            match mgr.get_document(doc_id) {
                Some(doc) => {
                    let layer = doc.layer(layer_id);
                    let alpha_locked = !is_mask_stroke
                        && layer.is_some_and(|l| l.meta.alpha_locked.unwrap_or(false));
                    let mask_default = layer.map_or(255, |l| l.grid.mask_default_value);
                    let selection = if is_selection_stroke {
                        None
                    } else {
                        doc.selection.as_ref().map(|s| s.clone_without_floating())
                    };
                    (alpha_locked, selection, mask_default)
                }
                None => (false, None, 255),
            }
        };
        let target = if is_selection_stroke {
            CpuStrokeTarget::Selection
        } else if is_mask_stroke {
            CpuStrokeTarget::Mask
        } else {
            CpuStrokeTarget::Raster
        };
        if let Some(cpu) = self.cpu.as_mut() {
            let tips = cpu.tips.resolve(brush);
            let mut stroke = CpuStroke::new(
                brush,
                tips,
                target,
                mono_layer,
                alpha_locked,
                selection,
                mask_default,
                doc_w,
                doc_h,
            );
            stroke.set_selection_erase(is_selection_erase);
            cpu.stroke = Some(stroke);
        }
    }

    /// Paints `dabs` into the CPU stroke; returns tiles touched for the first time.
    pub(super) fn cpu_stamp_dabs(&mut self, dabs: &[GpuBrushDab]) -> Vec<TileCoord> {
        self.cpu
            .as_mut()
            .and_then(|c| c.stroke.as_mut())
            .map(|s| s.stamp(dabs))
            .unwrap_or_default()
    }

    /// Hands the pre-stroke pixels of newly touched tiles to the CPU stroke. Must run right
    /// after `capture_cow_before_tiles` and before the next live update writes into the layer.
    pub(super) fn cpu_set_stroke_bases(&mut self, active: &ActiveGpuStroke, newly: &[TileCoord]) {
        if newly.is_empty() {
            return;
        }
        let Some(stroke) = self.cpu.as_mut().and_then(|c| c.stroke.as_mut()) else {
            return;
        };
        let scratch = Arc::clone(self.documents.read().scratch_backend());
        let befores = if active.is_mask_stroke {
            &active.before_mask_tiles
        } else {
            &active.before_tiles
        };
        for c in newly {
            let before = befores.get(c).and_then(|b| b.as_ref());
            stroke.set_base_tile(*c, before, Some(scratch.as_ref()));
        }
    }

    /// Writes the tiles the stroke changed since the last frame into the layer, so the CPU
    /// compositor shows the stroke live. History is recorded once, at pen-up.
    pub(super) fn cpu_apply_live_stroke_tiles(&mut self) {
        let Some(active) = self.active_gpu_stroke.as_ref() else {
            return;
        };
        let Some(stroke) = self.cpu.as_mut().and_then(|c| c.stroke.as_mut()) else {
            return;
        };
        if !stroke.has_pending() {
            return;
        }
        if stroke.target == CpuStrokeTarget::Selection {
            // Select pen / eraser: applied to the selection at pen-up (no live preview).
            stroke.discard_pending();
            return;
        }
        let tiles = stroke.take_live_tiles();
        let committed: Vec<(TileCoord, Vec<u8>, u64)> = tiles
            .into_iter()
            .map(|(c, px)| (c, px, allocate_tile_version()))
            .collect();
        let mut mgr = self.documents.write();
        let scratch = Arc::clone(mgr.scratch_backend());
        let Some(doc) = mgr.get_document_mut(&active.doc_id) else {
            return;
        };
        let Some(layer) = doc.layer_mut(&active.layer_id) else {
            return;
        };
        if active.is_mask_stroke {
            for (c, _, _) in &committed {
                let clean = active.before_mask_tiles.get(c).cloned().flatten();
                layer.grid.live_clean_mask.entry(*c).or_insert(clean);
            }
            let written: Vec<TileCoord> = committed.iter().map(|t| t.0).collect();
            let mut moved = super::tiles_changed_under_stroke(layer, active);
            moved.retain(|c, _| written.contains(c));
            let (mut deltas, _) = layer.grid.apply_gpu_committed_mask_tiles(
                &active.layer_id,
                committed,
                &active.before_mask_tiles,
            );
            crate::collab::rebase_finished_mask_stroke(
                &mut layer.grid,
                &mut deltas,
                &moved,
                |c| active.before_mask_tiles.get(&c).cloned().flatten(),
                Some(scratch.as_ref()),
            );
        } else {
            let mono_thresh = layer.meta.mono_threshold.unwrap_or(128);
            for (c, _, _) in &committed {
                let clean = active.before_tiles.get(c).cloned().flatten();
                layer.grid.live_clean.entry(*c).or_insert(clean);
            }
            let written: Vec<TileCoord> = committed.iter().map(|t| t.0).collect();
            let mut moved = super::tiles_changed_under_stroke(layer, active);
            moved.retain(|c, _| written.contains(c));
            let (mut deltas, mut cleared) = layer.grid.apply_gpu_committed_tiles(
                &active.layer_id,
                committed,
                &active.before_tiles,
                mono_thresh,
            );
            crate::collab::rebase_finished_stroke(
                &mut layer.grid,
                &mut deltas,
                &mut cleared,
                &moved,
                |c| active.before_tiles.get(&c).cloned().flatten(),
                Some(scratch.as_ref()),
            );
        }
    }

    /// Puts the pre-stroke tiles back into the layer when a CPU stroke is cancelled (the live
    /// stroke was written into the layer, unlike the GPU overlay).
    pub(super) fn cpu_revert_live_stroke(&mut self) {
        let Some(cpu) = self.cpu.as_mut() else {
            return;
        };
        let Some(stroke) = cpu.stroke.take() else {
            return;
        };
        let Some(active) = self.active_gpu_stroke.as_ref() else {
            return;
        };
        if stroke.target == CpuStrokeTarget::Selection {
            return;
        }
        let mut mgr = self.documents.write();
        let Some(doc) = mgr.get_document_mut(&active.doc_id) else {
            return;
        };
        let Some(layer) = doc.layer_mut(&active.layer_id) else {
            return;
        };
        if active.is_mask_stroke {
            for (c, before) in &active.before_mask_tiles {
                // Peers may have painted here meanwhile: only the own stroke goes away.
                let clean = layer.grid.live_clean_mask.get(c).cloned();
                match clean.as_ref().unwrap_or(before) {
                    Some(t) => {
                        layer.grid.mask_tiles.insert(*c, Arc::clone(t));
                    }
                    None => {
                        layer.grid.mask_tiles.remove(c);
                    }
                }
            }
            layer.grid.mask_version = layer.grid.mask_version.wrapping_add(1);
        } else {
            for (c, before) in &active.before_tiles {
                // Peers may have drawn here meanwhile: only the own stroke goes away.
                let clean = layer.grid.live_clean.get(c).cloned();
                match clean.as_ref().unwrap_or(before) {
                    Some(t) => {
                        layer.grid.tiles.insert(*c, Arc::clone(t));
                    }
                    None => {
                        layer.grid.tiles.remove(c);
                    }
                }
                layer.grid.mark_lod_ancestors_dirty(*c);
            }
            layer.grid.bump_version();
        }
        layer.grid.live_clean_mask.clear();
        layer.grid.live_clean.clear();
        self.dirty = true;
    }

    /// Pen-up for the CPU backend: re-raster (when the brush needs the full stroke), commit
    /// the final pixels with one history entry, emit the same events as the GPU path.
    pub(super) fn cpu_finish_and_commit_stroke(&mut self, lift_timestamp_ms: f64) {
        self.active_stroke_backend = 0;
        self.active_mouse_stroke_start = None;
        let Some(mut active) = self.active_gpu_stroke.take() else {
            if self.legacy_stroke_gen.is_active() {
                self.legacy_stroke_gen.end();
                self.dirty = true;
            }
            return;
        };

        let step = self.stroke_pipeline.end(lift_timestamp_ms);
        self.capture_collab_live_points(None, &step.sealed_segments);
        self.flush_collab_live_stroke();
        let finalized_points = step
            .finalized_points
            .unwrap_or_else(|| self.stroke_pipeline.committed_points().to_vec());
        if let Some(&last_pt) = finalized_points.last() {
            self.last_stroke_end_point = Some(last_pt);
        }
        let exit_vel = finalized_points.last().map(|p| p.velocity).unwrap_or(0.0);

        if active.brush.requires_finalize_reraster() && finalized_points.len() >= 2 {
            self.clear_pending_stroke_batch();
            let segs = polyline_to_bezier_segments(&finalized_points, 0.0);
            let total_len: f64 = finalized_points
                .windows(2)
                .map(|w| (w[1].x - w[0].x).hypot(w[1].y - w[0].y))
                .sum();
            let mut emitter = StrokeDabEmitter::new(
                active.brush.clone(),
                active.stroke_seed,
                active.primary_tip_metrics.0,
                active.primary_tip_metrics.1,
            );
            emitter.set_viewport_zoom(self.camera.zoom);
            let mut dabs = Vec::with_capacity(256);
            if let Some(first) = finalized_points.first() {
                emitter.emit_initial_point(first, Some(total_len), exit_vel, &mut dabs);
            }
            for seg in &segs {
                emitter.emit_segment(seg, Some(total_len), exit_vel, &mut dabs);
            }
            emitter.flush_pending_initial_point(Some(total_len), exit_vel, &mut dabs);
            if !active.symmetry_branches.is_empty() {
                Self::expand_dabs_for_symmetry(&mut dabs, &active.symmetry_branches);
            }
            if let Some(s) = self.cpu.as_mut().and_then(|c| c.stroke.as_mut()) {
                s.reset_accumulation();
            }
            self.active_stroke_dabs = dabs.len() as u64;
            let newly = self.cpu_stamp_dabs(&dabs);
            self.perf_counters.stamp_dispatches.fetch_add(1, Ordering::Relaxed);
            self.capture_cow_before_tiles(&mut active, &newly);
            self.cpu_set_stroke_bases(&active, &newly);
        } else {
            if !step.sealed_segments.is_empty() {
                self.accumulate_stroke_step(&mut active, None, &step.sealed_segments);
            }
            self.flush_pending_stroke_batch_for(&mut active, true);
        }

        let Some(mut stroke) = self.cpu.as_mut().and_then(|c| c.stroke.take()) else {
            self.dirty = true;
            return;
        };
        self.frame_dirty_doc_bounds = None;

        if active.is_selection_stroke {
            let alpha_tiles = stroke.selection_alpha_tiles();
            let sel_snap = {
                let mut mgr = self.documents.write();
                if let Some(doc) = mgr.get_document_mut(&active.doc_id) {
                    let mask = doc.selection.get_or_insert_with(|| {
                        crate::selection::SparseSelectionMask::new_empty(
                            doc.dimensions.width,
                            doc.dimensions.height,
                        )
                    });
                    mask.apply_alpha_tiles(&alpha_tiles, active.is_selection_erase);
                    let snap = mask.snapshot_meta();
                    if mask.is_empty() {
                        doc.selection = None;
                    }
                    doc.dirty_for_render = true;
                    Some(snap)
                } else {
                    None
                }
            };
            self.dirty = true;
            if let Some(selection) = sel_snap {
                self.has_selection_cache.store(selection.active, Ordering::Release);
                self.send_reliable_event(EngineEvent::SelectionChanged {
                    doc_id: active.doc_id,
                    selection,
                });
            }
            return;
        }

        // Final pixels of every touched tile, recomputed from the untouched base tiles.
        let t_readback = Instant::now();
        let final_tiles = stroke.commit_all_tiles();
        add_elapsed_ns(&self.perf_counters.ns_commit_readback, t_readback);
        let t_apply = Instant::now();

        struct Post {
            doc_id: String,
            layer_id: String,
            entry_id: Option<String>,
            dirty_rect: RectI32,
            history: crate::history::HistoryStateSnapshot,
            thumb_job: ThumbnailJob,
            stroke_id: String,
            is_mask: bool,
            touched_coords: Vec<TileCoord>,
            collab_capture_id: Option<u64>,
        }

        let post: Option<Post> = {
            let mut mgr = self.documents.write();
            let scratch = Arc::clone(mgr.scratch_backend());
            let Some(doc) = mgr.get_document_mut(&active.doc_id) else {
                self.dirty = true;
                return;
            };
            let doc_w = doc.dimensions.width;
            let doc_h = doc.dimensions.height;
            let doc_rect = RectI32::new(0, 0, doc_w, doc_h);
            let Some(layer) = doc.layer_mut(&active.layer_id) else {
                self.dirty = true;
                return;
            };
            let mut dirty_rect = RectI32::empty();
            for (c, _) in &final_tiles {
                dirty_rect = dirty_rect.union(RectI32::new(
                    c.tx * TILE_SIZE as i32,
                    c.ty * TILE_SIZE as i32,
                    TILE_SIZE as u32,
                    TILE_SIZE as u32,
                ));
            }
            let dirty_rect = dirty_rect.intersect(doc_rect);
            let committed: Vec<(TileCoord, Vec<u8>, u64)> = final_tiles
                .into_iter()
                .map(|(c, px)| (c, px, allocate_tile_version()))
                .collect();
            let mask_changed = active.is_mask_stroke;
            let (deltas, cleared) = if mask_changed {
                let moved = super::tiles_changed_under_stroke(layer, &active);
                let (mut d, _) = layer.grid.apply_gpu_committed_mask_tiles_with_epochs(
                    &active.layer_id,
                    committed,
                    &active.before_mask_tiles,
                    Some(&active.before_epochs),
                );
                crate::collab::rebase_finished_mask_stroke(
                    &mut layer.grid,
                    &mut d,
                    &moved,
                    |c| active.before_mask_tiles.get(&c).cloned().flatten(),
                    Some(scratch.as_ref()),
                );
                layer.grid.live_clean_mask.clear();
                layer.meta.mask_version = Some(layer.grid.mask_version);
                (d, Vec::new())
            } else {
                let mono_thresh = layer.meta.mono_threshold.unwrap_or(128);
                let moved = super::tiles_changed_under_stroke(layer, &active);
                let (mut d, mut cleared) = layer.grid.apply_gpu_committed_tiles_with_epochs(
                    &active.layer_id,
                    committed,
                    &active.before_tiles,
                    Some(&active.before_epochs),
                    mono_thresh,
                );
                crate::collab::rebase_finished_stroke(
                    &mut layer.grid,
                    &mut d,
                    &mut cleared,
                    &moved,
                    |c| active.before_tiles.get(&c).cloned().flatten(),
                    Some(scratch.as_ref()),
                );
                layer.grid.live_clean.clear();
                for set in layer.grid.dirty_lods.iter_mut() {
                    set.clear();
                }
                (d, cleared)
            };
            if deltas.is_empty() {
                None
            } else {
                let thumb_job = ThumbnailJob {
                    doc_id: active.doc_id.clone(),
                    layer_id: active.layer_id.clone(),
                    doc_w,
                    doc_h,
                    layer_version: layer.grid.layer_version,
                    is_mask: mask_changed,
                };
                let (action_type, label) = if mask_changed {
                    ("mask", "Mask Stroke")
                } else if active.brush.is_effective_eraser() {
                    ("erase", "Erase")
                } else {
                    ("brush", "Brush Stroke")
                };
                let touched_coords = super::stroke_touched_raster_coords(&deltas, &cleared);
                let stroke_id = format!("stroke-{}", active.stroke_seed);
                let entry_id = doc.record_stroke_deltas(
                    &active.layer_id,
                    action_type,
                    label,
                    deltas,
                    Some("local".to_string()),
                    Some(stroke_id.clone()),
                );
                let collab_capture_id = if mask_changed {
                    None
                } else {
                    crate::collab::capture_layer_tiles(doc, &active.layer_id, &touched_coords)
                        .and_then(|cap| crate::collab::store_tile_captures(vec![cap]))
                };
                let history = doc.history.snapshot();
                self.sync_viewport_frustum_locked(&mut mgr);
                Some(Post {
                    doc_id: active.doc_id.clone(),
                    layer_id: active.layer_id.clone(),
                    entry_id,
                    dirty_rect,
                    history,
                    thumb_job,
                    stroke_id,
                    is_mask: mask_changed,
                    touched_coords,
                    collab_capture_id,
                })
            }
        };
        add_elapsed_ns(&self.perf_counters.ns_commit_apply, t_apply);
        self.dirty = true;

        let Some(work) = post else {
            return;
        };
        self.trigger_memory_pager();
        if let Some(ref tx) = self.thumb_tx {
            let _ = tx.send(work.thumb_job);
        }
        let committed_pts: Vec<CommittedStrokePoint> = if self.collab_points_enabled {
            let n = finalized_points.len();
            let mut ends = Vec::with_capacity(n.min(2));
            if let Some(first) = finalized_points.first() {
                ends.push(CommittedStrokePoint::from(*first));
            }
            if n > 1 {
                if let Some(last) = finalized_points.last() {
                    ends.push(CommittedStrokePoint::from(*last));
                }
            }
            ends
        } else {
            Vec::new()
        };
        if let Some(eid) = work.entry_id {
            self.end_collab_live_for_commit(&work.stroke_id);
            self.send_reliable_event(EngineEvent::StrokeCommitted {
                doc_id: work.doc_id,
                layer_id: work.layer_id,
                entry_id: eid,
                dirty_rect: work.dirty_rect,
                history: work.history,
                points: committed_pts,
                stroke_id: work.stroke_id,
                is_mask: work.is_mask,
                touched_coords: work.touched_coords,
                collab_capture_id: work.collab_capture_id,
            });
        } else {
            self.send_reliable_event(EngineEvent::HistoryChanged {
                doc_id: work.doc_id,
                history: work.history,
            });
        }
    }

    // -----------------------------------------------------------------------------------------
    // Frame
    // -----------------------------------------------------------------------------------------

    fn cpu_cursor_overlay(&self) -> Option<CursorOverlay> {
        if !self.cursor_cfg.visible
            || self.cursor_over_occluded
            || self.navigator.is_active()
            || self.policy.modal_open
        {
            return None;
        }
        let (lx, ly) = self.cursor_local_phys?;
        let dpr = self.viewport.safe_dpr();
        let diam_css = (self.cursor_cfg.size * self.camera.zoom.max(0.01)).max(2.0);
        let shape_cfg = CursorConfig {
            use_tip_shape: self.cursor_cfg.use_tip_shape
                && !self.cursor_cfg.is_square
                && self.cursor_shape.is_some(),
            ..self.cursor_cfg
        };
        let (w_css, h_css) = crate::gpu::cursor_extent_css(&shape_cfg, diam_css);
        let angle = crate::gpu::compute_cursor_total_angle_rad(
            &self.cursor_cfg,
            &self.camera,
            self.cursor_dyn_angle_deg,
        );
        Some(CursorOverlay {
            cx: lx,
            cy: ly,
            half_w: w_css * dpr * 0.5,
            half_h: h_css * dpr * 0.5,
            angle_rad: angle,
            square: self.cursor_cfg.is_square,
        })
    }

    /// CPU replacement of `render_and_present`.
    pub(super) fn cpu_render_and_present(&mut self) {
        let t_frame = Instant::now();
        let frame_start_ms = clock::now_ms();

        self.cpu_apply_live_stroke_tiles();
        self.frame_dirty_doc_bounds = None;
        // Tiles of an active transform that scrolled into view (or did not fit the last budget).
        let transform_tiles_left =
            self.cpu_bake_visible_transform(Instant::now() + TRANSFORM_BAKE_BUDGET);

        let params = self.cpu_view_params();
        let cursor = self.cpu_cursor_overlay();
        if self.viewport_commit_pending {
            if let Some(cpu) = self.cpu.as_mut() {
                cpu.presenter.mark_commit_pending();
            }
        }

        let t_render = Instant::now();
        let result = {
            let mgr = self.documents.read();
            let scratch = Arc::clone(mgr.scratch_backend());
            let doc = mgr.active_document();
            match self.cpu.as_mut() {
                Some(cpu) => {
                    let ants_time = cpu.ants_time_sec();
                    let (_stats, dirty) =
                        cpu.render_frame(doc, Some(scratch.as_ref()), &params, cursor, ants_time);
                    drop(mgr);
                    cpu.present(dirty)
                }
                None => return,
            }
        };
        add_elapsed_ns(&self.perf_counters.ns_render, t_render);
        let frame_ns = t_frame.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        let frame_index = self.perf_counters.profiled_frames.fetch_add(1, Ordering::Relaxed);
        if frame_ns > self.perf_counters.ns_frame_max.load(Ordering::Relaxed) {
            self.perf_counters.ns_frame_max.store(frame_ns, Ordering::Relaxed);
            self.perf_counters.max_frame_index.store(frame_index, Ordering::Relaxed);
        }
        if frame_ns > 16_700_000 {
            self.perf_counters.frames_over_16ms.fetch_add(1, Ordering::Relaxed);
        }

        const MAX_CPU_PRESENT_FAILURES: u32 = 20;
        match result {
            PresentResult::Presented | PresentResult::Skipped => {
                self.viewport_commit_pending = false;
                self.legacy_pending_dabs.clear();
                self.dirty = false;
                self.skipped_retry_after_ms = 0.0;
                self.consecutive_failed_rebuilds = 0;
                if self.has_selection_cache.load(Ordering::Relaxed)
                    || self
                        .active_gpu_stroke
                        .as_ref()
                        .is_some_and(|s| s.is_selection_stroke)
                {
                    if let Some(cpu) = self.cpu.as_mut() {
                        cpu.mark_marching_ants_rendered(clock::now_ms());
                    }
                }
                if matches!(result, PresentResult::Presented) {
                    self.note_cpu_frame_presented(frame_start_ms);
                } else {
                    self.newest_input_timestamp_ms = 0.0;
                }
            }
            PresentResult::DeviceLost(why) => {
                // The D3D11 presenter rebuilds itself (and moves to D3D11 WARP after repeated
                // hardware losses) on the next frame; retry shortly with a full upload, but stop
                // after sustained failures so the recovery banner appears instead of looping forever.
                eprintln!("[ink-engine] CPU presenter lost its D3D11 device: {why}");
                self.last_device_lost_reason = format!("CPU presenter: {why}");
                self.consecutive_failed_rebuilds = self.consecutive_failed_rebuilds.saturating_add(1);
                if self.consecutive_failed_rebuilds >= MAX_CPU_PRESENT_FAILURES {
                    self.fatal_stop_reason = Some(format!(
                        "CPU compatibility presenter failed {} times in a row: {why}",
                        self.consecutive_failed_rebuilds
                    ));
                } else {
                    self.skipped_retry_after_ms = clock::now_ms() + 50.0;
                }
            }
            PresentResult::CompositionLost => {
                if let Some(cpu) = self.cpu.as_mut() {
                    cpu.presenter.recover_visual();
                }
                self.viewport_commit_pending = true;
                self.consecutive_failed_rebuilds = self.consecutive_failed_rebuilds.saturating_add(1);
                if self.consecutive_failed_rebuilds >= MAX_CPU_PRESENT_FAILURES {
                    self.fatal_stop_reason = Some(format!(
                        "CPU compatibility presenter lost DirectComposition {} times in a row",
                        self.consecutive_failed_rebuilds
                    ));
                } else {
                    self.skipped_retry_after_ms = clock::now_ms() + 50.0;
                }
            }
        }

        if transform_tiles_left {
            self.dirty = true;
        }
        if let Some(commit_ts) = self.pending_post_present_commit_ms.take() {
            self.finish_and_commit_gpu_stroke(commit_ts);
        }
    }

    fn note_cpu_frame_presented(&mut self, frame_start_ms: f64) {
        let after_ms = clock::now_ms();
        let frame_ms = (after_ms - frame_start_ms).max(0.01) as f32;
        self.ema_frame_time_ms = if self.ema_frame_time_ms <= 0.001 {
            frame_ms
        } else {
            self.ema_frame_time_ms * 0.8 + frame_ms * 0.2
        };
        if self.newest_input_timestamp_ms > 0.0 {
            let lat = (after_ms - self.newest_input_timestamp_ms) as f32;
            if (0.0..500.0).contains(&lat) {
                self.ema_input_latency_ms = if self.ema_input_latency_ms <= 0.001 {
                    lat
                } else {
                    self.ema_input_latency_ms * 0.75 + lat * 0.25
                };
            }
            self.newest_input_timestamp_ms = 0.0;
        }
        self.total_frames = self.total_frames.saturating_add(1);
        let throughput_fps = (1000.0 / self.ema_frame_time_ms.max(0.5)).min(MAX_DISPLAY_FPS);
        if self.last_present_ms > 0.0 {
            let dt_ms = after_ms - self.last_present_ms;
            if dt_ms > 0.1 && dt_ms < ACTIVE_FRAME_GAP_THRESHOLD_MS {
                self.ema_active_frame_interval_ms = if self.active_interval_count == 0 {
                    dt_ms as f32
                } else {
                    self.ema_active_frame_interval_ms * 0.75 + (dt_ms as f32) * 0.25
                };
                self.active_interval_count = self.active_interval_count.saturating_add(1);
                self.measured_fps = if self.active_interval_count >= 2 {
                    let cadence =
                        (1000.0 / self.ema_active_frame_interval_ms.max(0.5)).min(MAX_DISPLAY_FPS);
                    if self.ema_frame_time_ms < 16.0 && cadence < 30.0 {
                        throughput_fps
                    } else {
                        cadence
                    }
                } else {
                    throughput_fps
                };
            } else {
                self.active_interval_count = 0;
                self.ema_active_frame_interval_ms = 0.0;
                self.measured_fps = throughput_fps;
            }
        } else {
            self.active_interval_count = 0;
            self.ema_active_frame_interval_ms = 0.0;
            self.measured_fps = throughput_fps;
        }
        self.last_present_ms = after_ms;
        self.consecutive_zero_frame_recoveries = 0;

        let (sw, sh) = self.cpu.as_ref().map(|c| c.frame_size()).unwrap_or((0, 0));
        let (dw, dh) = self.backend_doc_size();
        let dropped = self.dropped_events.load(Ordering::Relaxed);
        if let Ok(mut g) = self.shared_diag.lock() {
            g.ready = true;
            g.fps = self.measured_fps;
            g.frame_time_ms = self.ema_frame_time_ms;
            g.input_to_present_ms = self.ema_input_latency_ms;
            g.swapchain_width = sw;
            g.swapchain_height = sh;
            g.doc_width = dw;
            g.doc_height = dh;
            g.active_stroke_dabs = self.active_stroke_dabs;
            g.total_frames_rendered = self.total_frames;
            g.is_idle = false;
            g.sync_readback_ms = self.ema_sync_readback_ms;
            g.dropped_events = dropped;
        }
    }
}

/// Document flatten for exports / Navigator / timelapse on the CPU backend.
fn cpu_flatten_document(
    doc: &crate::document::Document,
    scratch: Option<&dyn ScratchBackend>,
    options: &FlattenOptions,
) -> Result<(u32, u32, Vec<u8>), String> {
    use crate::io::compositor_cpu::{
        apply_canvas_texture_overlay_rgba8, composite_document_downscaled_rgba,
        composite_document_full_rgba,
    };
    let doc_w = doc.dimensions.width;
    let doc_h = doc.dimensions.height;
    let (mut w, mut h, mut rgba) = match (options.region, options.max_dim) {
        (None, Some(max_dim)) => composite_document_downscaled_rgba(doc, max_dim.max(1), false, scratch)?,
        (region, max_dim) => {
            let full = composite_document_full_rgba(doc, scratch)?;
            let mut full = (doc_w, doc_h, full);
            if doc.canvas_texture.is_some() {
                apply_canvas_texture_overlay_rgba8(&mut full.2, doc_w, doc_h, doc_w, doc_h, doc.canvas_texture.as_ref());
            }
            if let Some(r) = region {
                let r = r.intersect(RectI32::new(0, 0, doc_w, doc_h));
                if r.is_empty() {
                    return Err("Flatten region is outside the document".to_string());
                }
                let (rw, rh) = (r.width as usize, r.height as usize);
                let mut out = vec![0u8; rw * rh * 4];
                for y in 0..rh {
                    let src = ((r.y as usize + y) * doc_w as usize + r.x as usize) * 4;
                    out[y * rw * 4..(y + 1) * rw * 4].copy_from_slice(&full.2[src..src + rw * 4]);
                }
                full = (rw as u32, rh as u32, out);
            }
            match max_dim {
                Some(md) if full.0.max(full.1) > md.max(1) => downscale_box_rgba(&full.2, full.0, full.1, md.max(1)),
                _ => full,
            }
        }
    };
    if options.fill_white_background {
        for px in rgba.chunks_exact_mut(4) {
            let a = u32::from(px[3]);
            let inv = 255 - a;
            for c in &mut px[..3] {
                *c = ((u32::from(*c) * a + 255 * inv + 127) / 255) as u8;
            }
            px[3] = 255;
        }
    } else if options.show_checkerboard {
        for y in 0..h as usize {
            for x in 0..w as usize {
                let o = (y * w as usize + x) * 4;
                let bg: u32 = if ((x / 8) + (y / 8)) % 2 == 0 { 0x28 } else { 0x20 };
                let a = u32::from(rgba[o + 3]);
                let inv = 255 - a;
                for c in &mut rgba[o..o + 3] {
                    *c = ((u32::from(*c) * a + bg * inv + 127) / 255) as u8;
                }
                rgba[o + 3] = 255;
            }
        }
    }
    if w == 0 || h == 0 {
        w = 1;
        h = 1;
        rgba = vec![0; 4];
    }
    Ok((w, h, rgba))
}

/// Area-average downscale so the longest side is `max_dim`.
fn downscale_box_rgba(src: &[u8], sw: u32, sh: u32, max_dim: u32) -> (u32, u32, Vec<u8>) {
    let scale = max_dim as f64 / f64::from(sw.max(sh));
    let dw = ((f64::from(sw) * scale).round() as u32).clamp(1, max_dim);
    let dh = ((f64::from(sh) * scale).round() as u32).clamp(1, max_dim);
    let mut out = vec![0u8; dw as usize * dh as usize * 4];
    for y in 0..dh as usize {
        let y0 = y * sh as usize / dh as usize;
        let y1 = ((y + 1) * sh as usize / dh as usize).max(y0 + 1).min(sh as usize);
        for x in 0..dw as usize {
            let x0 = x * sw as usize / dw as usize;
            let x1 = ((x + 1) * sw as usize / dw as usize).max(x0 + 1).min(sw as usize);
            let mut acc = [0u64; 4];
            for yy in y0..y1 {
                for xx in x0..x1 {
                    let o = (yy * sw as usize + xx) * 4;
                    let a = u64::from(src[o + 3]);
                    acc[0] += u64::from(src[o]) * a;
                    acc[1] += u64::from(src[o + 1]) * a;
                    acc[2] += u64::from(src[o + 2]) * a;
                    acc[3] += a;
                }
            }
            let n = ((y1 - y0) * (x1 - x0)) as u64;
            let o = (y * dw as usize + x) * 4;
            if acc[3] > 0 {
                out[o] = (acc[0] / acc[3]) as u8;
                out[o + 1] = (acc[1] / acc[3]) as u8;
                out[o + 2] = (acc[2] / acc[3]) as u8;
                out[o + 3] = ((acc[3] + n / 2) / n) as u8;
            }
        }
    }
    (dw, dh, out)
}

/// The CPU frame (`0xAARRGGBB` words, `w * h`) as tightly packed opaque BGRA bytes.
#[cfg(target_os = "linux")]
pub(crate) fn cpu_frame_to_bgra(canvas: &[u32], (w, h): (u32, u32)) -> Result<(u32, u32, Vec<u8>), String> {
    let n = w as usize * h as usize;
    if n == 0 || canvas.len() < n {
        return Err("The canvas has not been drawn yet".to_string());
    }
    let mut out = Vec::with_capacity(n * 4);
    for &px in &canvas[..n] {
        out.extend_from_slice(&(px | 0xFF00_0000).to_le_bytes());
    }
    Ok((w, h, out))
}

#[cfg(all(test, target_os = "linux"))]
mod viewport_capture_tests {
    use super::cpu_frame_to_bgra;

    #[test]
    fn cpu_frame_becomes_opaque_bgra_bytes() {
        let (w, h, bgra) = cpu_frame_to_bgra(&[0x0011_2233, 0x80AA_BBCC], (2, 1)).unwrap();
        assert_eq!((w, h), (2, 1));
        assert_eq!(bgra, vec![0x33, 0x22, 0x11, 0xFF, 0xCC, 0xBB, 0xAA, 0xFF]);
        assert!(cpu_frame_to_bgra(&[], (0, 0)).is_err());
        assert!(cpu_frame_to_bgra(&[1], (2, 2)).is_err(), "short buffer");
    }
}
