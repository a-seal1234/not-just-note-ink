//! [NJN] Seam #1 — handlers for NJN-specific engine commands.
//!
//! The match bodies below moved verbatim out of `EngineCore::drain_commands`
//! (`engine.rs`). Upstream keeps a single dispatch arm:
//! `EngineCommand::Njn(cmd) => self.handle_njn_command(cmd),`.

use crate::engine::EngineCore;
use crate::stroke::{transform_screen_tilt_twist_to_doc, StrokePoint};
use crate::types::EngineCommand;

use super::command::NjnCommand;

impl EngineCore {
    /// [NJN] Seam #1: single dispatch entry for every NJN-specific command.
    pub(crate) fn handle_njn_command(&mut self, cmd: NjnCommand) {
        match cmd {
            NjnCommand::UpdateVectorMesh {
                doc_id,
                layer_id,
                vertices,
                indices,
                color,
                opacity,
            } => {
                // Phase 2: Forward to the compositor for GPU rendering first
                // (the compositor needs the data before we move it into the HashMap).
                if let Some(r) = self.renderer.0.as_mut() {
                    r.update_vector_mesh(
                        &layer_id,
                        vertices.clone(),
                        indices.clone(),
                        color,
                        opacity,
                    );
                }
                // Store in the engine's runtime HashMap (never persisted to OPFS).
                self.vector_meshes.insert(
                    (doc_id, layer_id),
                    crate::vector_mesh::VectorMeshData {
                        vertices,
                        indices,
                        color,
                        opacity,
                    },
                );
                self.dirty = true;
            }
            NjnCommand::ClearVectorMesh { doc_id, layer_id } => {
                if let Some(r) = self.renderer.0.as_mut() {
                    r.clear_vector_layer(&doc_id, &layer_id);
                }
                self.vector_meshes.remove(&(doc_id, layer_id));
                self.dirty = true;
            }
            NjnCommand::RebuildVectorMesh { doc_id, layer_id } => {
                self.rebuild_vector_layer_mesh(&doc_id, &layer_id);
            }
            NjnCommand::VectorStrokeBegin {
                doc_id,
                layer_id,
                temp_id,
                style,
                sample,
            } => {
                let (doc_w, doc_h) = {
                    let docs = self.documents.read();
                    docs.get_document(&doc_id)
                        .map(|d| (d.dimensions.width as f64, d.dimensions.height as f64))
                        .unwrap_or((0.0, 0.0))
                };
                if doc_w > 0.0 && doc_h > 0.0 {
                    // Phase C: capture a deterministic per-stroke seed + content-addressed brush
                    // snapshot hash, and register the brush in the document content store so the
                    // save pass GC keeps it alive while strokes reference it.
                    let brush_snapshot =
                        serde_json::to_value(&self.full_brush).unwrap_or(serde_json::Value::Null);
                    let brush_hash = crate::io::content_store::stored_hash(&brush_snapshot);
                    let stroke_seed = style.seed.unwrap_or_else(|| {
                        let next = self.stroke_id_counter.wrapping_add(1);
                        next.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0x517C_C1B7_2722_0A95
                    });
                    let active_mask_hash = {
                        let docs = self.documents.read();
                        docs.get_document(&doc_id)
                            .and_then(|doc| doc.selection.as_ref())
                            .map(|sel| {
                                let (desc, tiles) =
                                    crate::io::content_store::mask_snapshot_from_selection(sel);
                                crate::io::content_store::stored_mask_hash(&desc, &tiles)
                            })
                    };
                    {
                        let mut docs = self.documents.write();
                        if let Some(doc) = docs.get_document_mut(&doc_id) {
                            doc.content_store.insert(
                                brush_hash.clone(),
                                crate::io::content_store::StoredContent::Brush {
                                    config: brush_snapshot,
                                    preset_key: style.brush_id.clone(),
                                },
                            );
                            if let (Some(sel), Some(mask_hash)) =
                                (doc.selection.as_ref(), active_mask_hash.as_ref())
                            {
                                let (descriptor, tile_bytes) =
                                    crate::io::content_store::mask_snapshot_from_selection(sel);
                                doc.content_store.insert(
                                    mask_hash.clone(),
                                    crate::io::content_store::StoredContent::Mask {
                                        descriptor,
                                        tile_bytes,
                                    },
                                );
                            }
                        }
                    }
                    let mut style = style.clone();
                    if style.seed.is_none() {
                        style.seed = Some(stroke_seed);
                    }
                    if style.brush_hash.is_none() {
                        style.brush_hash = Some(brush_hash);
                    }
                    if style.active_mask_hash.is_none() {
                        style.active_mask_hash = active_mask_hash;
                    }
                    // D2.1 (Pitfall 3): per-stroke dynamics live in `brush_overrides` only.
                    // Starting a stroke must NOT mutate layer-wide `layer_brush_defaults` /
                    // `layer_brush_rev` — only `SetVectorLayerBrush` may do that.
                    let (dx, dy) = crate::vector::canvas_css_to_doc(
                        &self.camera,
                        doc_w,
                        doc_h,
                        sample.screen_x,
                        sample.screen_y,
                    );
                    let mut in_flight = crate::vector::InFlightVectorStroke {
                        doc_id: doc_id.clone(),
                        layer_id: layer_id.clone(),
                        temp_id,
                        style: style.clone(),
                        knots: Vec::with_capacity(64),
                        erased_vec_nums: Vec::new(),
                    };
                    if style.tool == crate::vector::VectorTool::Eraser {
                        self.vector_stroke_pipeline.reset();
                        let tol = (style.base_width.max(4.0) as f64) * 0.5;
                        let mut docs = self.documents.write();
                        if let Some(doc) = docs.get_document_mut(&doc_id) {
                            if let Some(layer) = doc.layer_mut(&layer_id) {
                                if let Some(state) = layer.meta.vector_strokes.as_mut() {
                                    if let Some(hit) =
                                        crate::vector::hit_test_layer(state, dx, dy, tol)
                                    {
                                        if state.delete_stroke(hit).is_some() {
                                            layer.grid.bump_version();
                                            in_flight.erased_vec_nums.push(hit);
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        let (doc_tx, doc_ty, doc_tw) = transform_screen_tilt_twist_to_doc(
                            sample.tilt_x.unwrap_or(0.0),
                            sample.tilt_y.unwrap_or(0.0),
                            sample.twist.unwrap_or(0.0),
                            self.camera.rotation,
                            self.camera.flip_x,
                            self.camera.flip_y,
                            sample.twist.unwrap_or(0.0).abs() > 1e-4,
                        );
                        let (pipe_cfg, stab_mode, pull_r) =
                            self.build_vector_pipeline_config(&style);
                        self.vector_stroke_pipeline
                            .set_stabilizer_mode(stab_mode, pull_r);
                        self.vector_stroke_pipeline.begin(
                            dx,
                            dy,
                            sample.pressure,
                            doc_tx,
                            doc_ty,
                            doc_tw,
                            sample.timestamp_ms,
                            false,
                            None,
                            pipe_cfg,
                        );
                        Self::sync_in_flight_vector_knots_from_pipeline(
                            &self.vector_stroke_pipeline,
                            &mut in_flight,
                        );
                    }
                    self.in_flight_vector_stroke = Some(in_flight);
                    self.rebuild_vector_layer_mesh(&doc_id, &layer_id);
                }
            }
            NjnCommand::VectorStrokePushPoints {
                doc_id,
                layer_id,
                temp_id,
                samples,
            } => {
                let matches = self.in_flight_vector_stroke.as_ref().is_some_and(|s| {
                    s.doc_id == doc_id && s.layer_id == layer_id && s.temp_id == temp_id
                });
                if matches {
                    let (doc_w, doc_h) = {
                        let docs = self.documents.read();
                        docs.get_document(&doc_id)
                            .map(|d| (d.dimensions.width as f64, d.dimensions.height as f64))
                            .unwrap_or((0.0, 0.0))
                    };
                    if doc_w > 0.0 && doc_h > 0.0 {
                        let cam = self.camera;
                        if let Some(in_flight) = self.in_flight_vector_stroke.as_mut() {
                            if in_flight.style.tool == crate::vector::VectorTool::Eraser {
                                let tol = (in_flight.style.base_width.max(4.0) as f64) * 0.5;
                                let mut docs = self.documents.write();
                                if let Some(doc) = docs.get_document_mut(&doc_id) {
                                    if let Some(layer) = doc.layer_mut(&layer_id) {
                                        if let Some(state) = layer.meta.vector_strokes.as_mut() {
                                            for sample in samples {
                                                let (dx, dy) = crate::vector::canvas_css_to_doc(
                                                    &cam,
                                                    doc_w,
                                                    doc_h,
                                                    sample.screen_x,
                                                    sample.screen_y,
                                                );
                                                if let Some(hit) = crate::vector::hit_test_layer(
                                                    state, dx, dy, tol,
                                                ) {
                                                    if state.delete_stroke(hit).is_some() {
                                                        layer.grid.bump_version();
                                                        in_flight.erased_vec_nums.push(hit);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            } else {
                                for sample in samples {
                                    let (dx, dy) = crate::vector::canvas_css_to_doc(
                                        &cam,
                                        doc_w,
                                        doc_h,
                                        sample.screen_x,
                                        sample.screen_y,
                                    );
                                    let (doc_tx, doc_ty, doc_tw) =
                                        transform_screen_tilt_twist_to_doc(
                                            sample.tilt_x.unwrap_or(0.0),
                                            sample.tilt_y.unwrap_or(0.0),
                                            sample.twist.unwrap_or(0.0),
                                            cam.rotation,
                                            cam.flip_x,
                                            cam.flip_y,
                                            sample.twist.unwrap_or(0.0).abs() > 1e-4,
                                        );
                                    self.vector_stroke_pipeline.push_move(
                                        dx,
                                        dy,
                                        sample.pressure,
                                        doc_tx,
                                        doc_ty,
                                        doc_tw,
                                        sample.timestamp_ms,
                                        false,
                                    );
                                }
                                Self::sync_in_flight_vector_knots_from_pipeline(
                                    &self.vector_stroke_pipeline,
                                    in_flight,
                                );
                            }
                        }
                        self.rebuild_vector_layer_mesh(&doc_id, &layer_id);
                    }
                }
            }
            NjnCommand::VectorStrokeEnd {
                doc_id,
                layer_id,
                temp_id,
                defer_to_host,
                reply,
            } => {
                let result = {
                    let matches = self.in_flight_vector_stroke.as_ref().is_some_and(|s| {
                        s.doc_id == doc_id && s.layer_id == layer_id && s.temp_id == temp_id
                    });
                    if !matches {
                        None
                    } else if let Some(mut in_flight) = self.in_flight_vector_stroke.take() {
                        if in_flight.style.tool == crate::vector::VectorTool::Eraser {
                            self.vector_stroke_pipeline.reset();
                            Some(crate::vector::VectorStrokeEndResult {
                                temp_id: in_flight.temp_id,
                                vec_num: None,
                                pending: false,
                                bounds: crate::vector::Bounds::default(),
                                rev: 0,
                                erased_vec_nums: in_flight.erased_vec_nums,
                                stroke: None,
                            })
                        } else {
                            let lift_ts =
                                self.vector_stroke_pipeline.stabilizer().last_timestamp_ms();
                            let step = self.vector_stroke_pipeline.end(lift_ts);
                            let mut finalized_pts = step.finalized_points.unwrap_or_else(|| {
                                self.vector_stroke_pipeline.committed_points().to_vec()
                            });
                            if finalized_pts.is_empty() {
                                // Tap with no pipeline output: fall back to the live knots.
                                finalized_pts = in_flight
                                    .knots
                                    .iter()
                                    .map(|k| StrokePoint {
                                        x: k.x,
                                        y: k.y,
                                        pressure: k.pressure,
                                        width: k.width,
                                        tilt_x: k.tilt_x.unwrap_or(0.0),
                                        tilt_y: k.tilt_y.unwrap_or(0.0),
                                        twist: k.twist.unwrap_or(0.0),
                                        velocity: 0.0,
                                        timestamp_ms: k.timestamp,
                                        is_corner: k.handle_type
                                            == Some(crate::vector::BezierHandleType::Corner),
                                    })
                                    .collect();
                            }
                            if finalized_pts.is_empty() {
                                None
                            } else {
                                // Persist the width dynamics that produced this stroke so it can be
                                // re-evaluated non-destructively on any machine (Phase B).
                                let bo = in_flight.style.brush_overrides.get_or_insert_with(
                                    crate::vector::BrushOverrides::default,
                                );
                                if bo.use_pressure.is_none() {
                                    bo.use_pressure = Some(
                                        in_flight
                                            .style
                                            .use_pressure
                                            .unwrap_or(self.full_brush.use_pressure),
                                    );
                                }
                                if bo.min_size_factor.is_none() {
                                    bo.min_size_factor = Some(
                                        in_flight
                                            .style
                                            .min_size_factor
                                            .unwrap_or(self.full_brush.min_size_factor),
                                    );
                                }
                                if bo.pressure_curve.is_none() {
                                    bo.pressure_curve = self
                                        .full_brush
                                        .effective_pressure_curve()
                                        .map(|p| p.to_vec());
                                }
                                let taper = in_flight
                                    .style
                                    .taper
                                    .as_ref()
                                    .or(self.full_brush.taper.as_ref());
                                // Resolve draw zoom: prefer the zoom captured on Begin, otherwise
                                // fall back to the live camera zoom.
                                let draw_zoom = in_flight
                                    .style
                                    .zoom
                                    .filter(|z| z.is_finite() && *z > 0.0)
                                    .map(f64::from)
                                    .unwrap_or_else(|| (self.camera.zoom as f64).max(0.05));
                                in_flight.style.zoom = Some(draw_zoom as f32);
                                let tol = crate::vector::simplify::resolve_effective_tolerance(
                                    in_flight.style.simplify_tolerance.unwrap_or(0.35),
                                    draw_zoom,
                                    in_flight.style.base_width as f64,
                                );
                                let mut stroke = crate::vector::finalize_vector_stroke_from_points(
                                    &in_flight,
                                    &finalized_pts,
                                    taper,
                                    tol,
                                );
                                if stroke.name.is_none() {
                                    stroke.name = Some(temp_id.clone());
                                }
                                // Phase C: guarantee deterministic seed + brush snapshot hash
                                // survive even when Begin supplied neither.
                                if stroke.seed.is_none() {
                                    stroke.seed = Some(in_flight.style.seed.unwrap_or_else(|| {
                                        let next = self.stroke_id_counter.wrapping_add(1);
                                        next.wrapping_mul(0x9E37_79B9_7F4A_7C15)
                                            ^ 0x517C_C1B7_2722_0A95
                                    }));
                                }
                                if stroke.brush_hash.is_none() {
                                    let snap = serde_json::to_value(&self.full_brush)
                                        .unwrap_or(serde_json::Value::Null);
                                    let hash = crate::io::content_store::stored_hash(&snap);
                                    stroke.brush_hash = Some(hash.clone());
                                    let mut docs = self.documents.write();
                                    if let Some(doc) = docs.get_document_mut(&doc_id) {
                                        doc.content_store.insert(
                                            hash,
                                            crate::io::content_store::StoredContent::Brush {
                                                config: snap,
                                                preset_key: stroke.brush_id.clone(),
                                            },
                                        );
                                    }
                                }
                                self.last_stroke_end_point = finalized_pts.last().copied();
                                let bounds = stroke.bounds;
                                let mut docs = self.documents.write();
                                let vec_num = if let Some(doc) = docs.get_document_mut(&doc_id) {
                                    let mut stroke_lists: Option<(
                                        Vec<serde_json::Value>,
                                        Vec<serde_json::Value>,
                                    )> = None;
                                    let assigned = if let Some(layer) = doc.layer_mut(&layer_id) {
                                        let before = layer
                                            .meta
                                            .vector_strokes
                                            .as_ref()
                                            .map(|s| {
                                                crate::document::doc::doc_njn::vector_state_to_stroke_json_list(s)
                                            })
                                            .unwrap_or_default();
                                        let state = layer.meta.vector_strokes.get_or_insert_with(
                                            crate::vector::VectorLayerState::new,
                                        );
                                        let assigned = if defer_to_host {
                                            state.add_pending(temp_id.clone(), stroke.clone());
                                            None
                                        } else {
                                            Some(state.insert_stroke(stroke.clone()))
                                        };
                                        if assigned.is_some() {
                                            layer.grid.bump_version();
                                        }
                                        let after = layer
                                            .meta
                                            .vector_strokes
                                            .as_ref()
                                            .map(|s| {
                                                crate::document::doc::doc_njn::vector_state_to_stroke_json_list(s)
                                            })
                                            .unwrap_or_default();
                                        stroke_lists = Some((before, after));
                                        assigned
                                    } else {
                                        None
                                    };
                                    if assigned.is_some() {
                                        if let Some((before, after)) = stroke_lists {
                                            if let Some(delta) =
                                                crate::history::StrokeListDelta::between(
                                                    &layer_id, &before, &after,
                                                )
                                            {
                                                doc.record_layer_step(
                                                    &layer_id,
                                                    "vector_stroke",
                                                    "Vector Stroke",
                                                    Vec::new(),
                                                    Some(delta),
                                                    None,
                                                    None,
                                                );
                                            }
                                        }
                                    }
                                    assigned
                                } else {
                                    None
                                };
                                // Phase D: append to command log for replay/reconstruction.
                                if let Some(vnum) = vec_num {
                                    if let Some(doc) = docs.get_document_mut(&doc_id) {
                                        // Capture the actual alpha_locked state from the layer.
                                        let alpha_locked = doc
                                            .layer(&layer_id)
                                            .map(|l| l.meta.alpha_locked.unwrap_or(false))
                                            .unwrap_or(false);
                                        doc.command_log.append(
                                            crate::io::command_log::DocOp::Stroke {
                                                layer_id: layer_id.clone(),
                                                vec_num: vnum,
                                                stroke: stroke.clone(),
                                                brush_hash: stroke.brush_hash.clone(),
                                                seed: stroke.seed,
                                                draw_zoom: stroke.draw_zoom,
                                                active_mask_hash: stroke.active_mask_hash.clone(),
                                                alpha_locked,
                                            },
                                        );
                                    }
                                }
                                if let Some(vnum) = vec_num {
                                    stroke.vec_num = vnum;
                                }
                                Some(crate::vector::VectorStrokeEndResult {
                                    temp_id,
                                    vec_num,
                                    pending: defer_to_host,
                                    bounds,
                                    rev: 0,
                                    erased_vec_nums: Vec::new(),
                                    stroke: Some(stroke),
                                })
                            }
                        }
                    } else {
                        None
                    }
                };
                if let Some(reply) = reply {
                    let _ = reply.send(result);
                }
                self.rebuild_vector_layer_mesh(&doc_id, &layer_id);
            }
            NjnCommand::VectorStrokeCancel {
                doc_id,
                layer_id,
                temp_id,
            } => {
                let matches = self.in_flight_vector_stroke.as_ref().is_some_and(|s| {
                    s.doc_id == doc_id && s.layer_id == layer_id && s.temp_id == temp_id
                });
                if matches {
                    // Eraser cancel: strokes hard-deleted during this drag must be restored
                    // (snapshots live in the layer's VectorOp::Delete history entries).
                    if let Some(in_flight) = self.in_flight_vector_stroke.take() {
                        if in_flight.style.tool == crate::vector::VectorTool::Eraser
                            && !in_flight.erased_vec_nums.is_empty()
                        {
                            let mut docs = self.documents.write();
                            if let Some(doc) = docs.get_document_mut(&doc_id) {
                                if let Some(layer) = doc.layer_mut(&layer_id) {
                                    if let Some(state) = layer.meta.vector_strokes.as_mut() {
                                        let restored =
                                            state.cancel_erased(&in_flight.erased_vec_nums);
                                        if restored > 0 {
                                            layer.grid.bump_version();
                                        }
                                    }
                                }
                            }
                        }
                    }
                    self.vector_stroke_pipeline.reset();
                    self.in_flight_vector_stroke = None;
                    self.rebuild_vector_layer_mesh(&doc_id, &layer_id);
                }
            }

            NjnCommand::SetVectorLayerBrush {
                doc_id,
                layer_id,
                brush_config,
                preset_key,
                reply,
            } => {
                let result = (|| -> Result<super::command::SetVectorLayerBrushResult, String> {
                    // 1. Content-addressed hash of the brush config.
                    let brush_hash = crate::io::content_store::stored_hash(&brush_config);
                    // 2. Register the brush snapshot in the document content store.
                    {
                        let mut docs = self.documents.write();
                        if let Some(doc) = docs.get_document_mut(&doc_id) {
                            doc.content_store.insert(
                                brush_hash.clone(),
                                crate::io::content_store::StoredContent::Brush {
                                    config: brush_config.clone(),
                                    preset_key,
                                },
                            );
                        }
                    }
                    // 3. Derive layer-wide stroke defaults from the brush config.
                    let defaults = serde_json::from_value::<crate::vector::StrokeDefaultDynamics>(
                        brush_config.clone(),
                    )
                    .unwrap_or_default();
                    // 4. Apply the layer brush swap (records VectorOp::SetLayerBrush).
                    let layer_brush_rev = {
                        let mut docs = self.documents.write();
                        let doc = docs
                            .get_document_mut(&doc_id)
                            .ok_or_else(|| format!("document not found: {doc_id}"))?;
                        let layer = doc
                            .layer_mut(&layer_id)
                            .ok_or_else(|| format!("layer not found: {layer_id}"))?;
                        let state = layer
                            .meta
                            .vector_strokes
                            .get_or_insert_with(crate::vector::VectorLayerState::new);
                        state.set_layer_brush(Some(brush_hash.clone()), Some(defaults))
                    };
                    // 5. Bump the grid version + preview generation.
                    {
                        let mut docs = self.documents.write();
                        if let Some(doc) = docs.get_document_mut(&doc_id) {
                            if let Some(layer) = doc.layer_mut(&layer_id) {
                                layer.grid.bump_version();
                            }
                            doc.preview_gen = doc.preview_gen.wrapping_add(1);
                        }
                    }
                    // 6. Record the command-log entry for offline reconstruction.
                    {
                        let mut docs = self.documents.write();
                        if let Some(doc) = docs.get_document_mut(&doc_id) {
                            doc.command_log.append(
                                crate::io::command_log::DocOp::ChangeLayerBrush {
                                    layer_id: layer_id.clone(),
                                    brush_config: brush_config.clone(),
                                    brush_hash: Some(brush_hash.clone()),
                                },
                            );
                        }
                    }
                    // 7. Rebuild the vector mesh so the new brush renders immediately.
                    self.rebuild_vector_layer_mesh(&doc_id, &layer_id);
                    let preview_gen = {
                        let docs = self.documents.read();
                        docs.get_document(&doc_id)
                            .map(|d| d.preview_gen)
                            .unwrap_or(0)
                    };
                    Ok(super::command::SetVectorLayerBrushResult {
                        brush_hash,
                        layer_brush_rev,
                        preview_gen,
                    })
                })();
                if let Some(tx) = reply {
                    let _ = tx.send(result);
                }
            }

            NjnCommand::SetWorldLayout(world) => {
                // Continuous Scroll bookkeeping: no renderer state changes, but the
                // new bounds may tighten/loosen the current pan, so re-clamp.
                if self.world_layout != world {
                    self.world_layout = world;
                    let clamped = self.sanitize_and_clamp_camera(self.camera);
                    if clamped != self.camera {
                        self.camera = clamped;
                        self.sync_viewport_frustum();
                    }
                    self.dirty = true;
                }
            }

            NjnCommand::DetachSurface { done } => {
                let res = self.detach_surface_now();
                let _ = done.send(res);
            }
            NjnCommand::AttachSurface { target, done } => {
                let res = self.attach_surface_now(target);
                let ok = res.is_ok();
                let _ = done.send(res);
                if ok {
                    // Replay everything parked while detached, now that a
                    // renderer exists again. Drain into a local vec first
                    // (handling may detach again; then re-park the rest).
                    let parked: Vec<EngineCommand> = self.parked_deferred.drain(..).collect();
                    for c in parked {
                        if self.gpu_parked() {
                            self.parked_deferred.push_back(c);
                        } else if let Some(reply_tx) = self.execute_parked_command(c) {
                            let _ = reply_tx;
                        }
                    }
                }
            }
        }
    }
}
