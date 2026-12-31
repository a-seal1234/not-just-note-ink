//! [NJN] Seam #1 — NJN-specific engine commands.
//!
//! These variants moved verbatim out of the upstream `EngineCommand` enum
//! (`types.rs`), which now carries a single `Njn(NjnCommand)` variant. The
//! handler side lives in [`super::handler`].

#[derive(Clone)]
pub enum NjnCommand {
    /// Continuous Scroll: replaces the World-Space layout the camera clamp uses so panning
    /// can travel across the full multi-page notebook (`None` = legacy single-artboard clamp).
    SetWorldLayout(Option<crate::types::WorldLayoutBounds>),

    /// Drops the live swapchain surface WITHOUT stopping the engine thread or losing the
    /// document/history/GPU tile state (Android `SurfaceView` destroyed: app backgrounded,
    /// screen off, rotation). The loop parks in a paused state — no presenting, no
    /// busy-spin — until `AttachSurface`. The host must reply via `done` only after the
    /// render thread has dropped the `wgpu::Surface` (so it may safely release its window
    /// reference). Idempotent: detaching an already-detached engine is a no-op success.
    DetachSurface {
        done: crossbeam_channel::Sender<Result<(), String>>,
    },
    /// Creates a fresh swapchain surface on the given target and resumes presenting,
    /// preserving the document/history/GPU state kept across `DetachSurface`. Reuses the
    /// device-rebuild seam (`GpuRenderer::new_with_options` +
    /// `surface_target_for_recovery` bookkeeping) instead of respawning the thread.
    /// `done` replies `Ok(())` once the new surface is configured at the current viewport.
    AttachSurface {
        target: crate::types::SurfaceTarget,
        done: crossbeam_channel::Sender<Result<(), String>>,
    },

    /// Phase 2: Uploads a transient vector mesh (triangulated outline triangles) for a
    /// Vector Layer. Stored in a runtime HashMap — never persisted to OPFS. The compositor
    /// draws these triangles in the layer's z-order slot with a flat-color shader.
    UpdateVectorMesh {
        doc_id: String,
        layer_id: String,
        vertices: Vec<f64>,
        indices: Vec<u32>,
        color: [f32; 4],
        opacity: f32,
    },
    /// Phase 2: Clears the transient vector mesh for a Vector Layer (erase / undo / delete).
    ClearVectorMesh { doc_id: String, layer_id: String },
    /// Phase 2 Hard Cutover: Rebuilds a Vector Layer's GPU mesh directly from Rust
    /// `VectorLayerState` (+ optional active `in_flight_vector_stroke`) and marks dirty.
    RebuildVectorMesh { doc_id: String, layer_id: String },
    /// Begins a raw-pointer vector stroke (canvas-local CSS px).
    VectorStrokeBegin {
        doc_id: String,
        layer_id: String,
        temp_id: crate::vector::TempId,
        style: crate::vector::ActiveVectorToolStyle,
        sample: crate::vector::RawPointerSample,
    },
    /// Appends a coalesced batch of raw pointer samples to the active vector stroke.
    VectorStrokePushPoints {
        doc_id: String,
        layer_id: String,
        temp_id: crate::vector::TempId,
        samples: Vec<crate::vector::RawPointerSample>,
    },
    /// Finalizes the active vector stroke.
    /// `defer_to_host = false`: commits immediately with a fresh `vec_num` (single-user).
    /// `defer_to_host = true`: stores in `pending_strokes` until `VectorPromotePending` (collab).
    /// `reply` (optional): the engine sends back `Some(VectorStrokeEndResult)` once committed,
    /// or `None` when there was no matching in-flight stroke / empty knots.
    VectorStrokeEnd {
        doc_id: String,
        layer_id: String,
        temp_id: crate::vector::TempId,
        defer_to_host: bool,
        reply: Option<crossbeam_channel::Sender<Option<crate::vector::VectorStrokeEndResult>>>,
    },
    /// Cancels and discards the active in-flight vector stroke.
    VectorStrokeCancel {
        doc_id: String,
        layer_id: String,
        temp_id: crate::vector::TempId,
    },
    /// D2.1: Layer-wide brush swap — records `DocOp::ChangeLayerBrush`, inserts the brush
    /// snapshot into `ContentStore`, bumps `preview_gen`, and rebuilds the vector mesh.
    SetVectorLayerBrush {
        doc_id: String,
        layer_id: String,
        brush_config: serde_json::Value,
        preset_key: Option<String>,
        reply: Option<crossbeam_channel::Sender<Result<SetVectorLayerBrushResult, String>>>,
    },
}

/// D2.1: Result payload for `NjnCommand::SetVectorLayerBrush`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetVectorLayerBrushResult {
    pub brush_hash: String,
    pub layer_brush_rev: u64,
    pub preview_gen: u64,
}
