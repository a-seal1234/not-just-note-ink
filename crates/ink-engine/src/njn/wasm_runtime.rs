//! [NJN] Seam #5 — WASM runtime extracted from `engine.rs`.
//!
//! WASM single-thread spawn/drain logic: `EngineHandle::spawn_wasm`,
//! `wasm_drain_one`, `step`, and the in-memory scratch backend selection.
//! Declared as a child of `crate::engine` via `#[path]` so these impl
//! blocks can reach `EngineCore`'s private fields without widening their
//! visibility. Upstream `engine.rs` keeps only the `// [NJN]` mod decl.

use crate::engine::*;

/// WASM scratch backend: in-memory only (no sync file I/O on main thread;
/// async OPFS comes in Phase 2 with OffscreenCanvas Worker).
#[cfg(target_arch = "wasm32")]
pub(crate) fn wasm_scratch_backend() -> Arc<dyn ScratchBackend> {
    Arc::new(InMemoryScratchBackend::new())
}

#[cfg(target_arch = "wasm32")]
impl EngineHandle {
    /// WASM single-thread: drain one command batch by calling `EngineCore::step()`.
    /// Used by the inline request-reply APIs that would normally `recv_timeout` on a
    /// channel back from the render thread.
    #[inline]
    pub fn wasm_drain_one(&self) {
        if let Some(core) = self.core.borrow_mut().as_mut() {
            let _ = core.step();
        }
    }

    /// WASM single-thread: creates the engine core directly (no dedicated thread).
    /// The caller must `.await` this before the first `EngineCore::step()`.
    pub async fn spawn_wasm(
        canvas: WasmCanvas,
        config: EngineConfig,
    ) -> Result<(Self, InputProducers), String> {
        let wake = WakeSignal::new();
        let (producers, consumers) = create_input_rings(&wake);
        let (cmd_tx, cmd_rx) = crossbeam_channel::unbounded::<EngineCommand>();
        let (event_tx, event_rx) = crossbeam_channel::unbounded::<EngineEvent>();
        let hit_test = SharedHitTest::new();
        // WASM: L3 scratch disk paging disabled (no sync file I/O on main thread).
        let scratch = wasm_scratch_backend();
        let vram_budget = config.memory_budget.vram_budget_bytes;
        let documents = Arc::new(RwLock::new(DocumentManager::new(
            config.memory_budget,
            scratch,
        )));
        // Create a blank document so the stroke engine has a target to draw on.
        {
            let mut mgr = documents.write();
            let dimensions = crate::document::types::CanvasDimensions {
                width: config.doc_width,
                height: config.doc_height,
                dpi: 300,
            };
            mgr.create_document(
                "wasm-doc",
                "WASM Spike",
                dimensions,
                crate::document::types::CanvasColorMode::Color,
                "#FFFFFF",
                0.0,
            );
        }
        let gpu_pool_stats = Arc::new(RwLock::new(GpuPoolStats::default()));
        let diagnostics = Arc::new(Mutex::new(EngineDiagnostics {
            doc_width: config.doc_width,
            doc_height: config.doc_height,
            gpu_vram_budget_bytes: vram_budget,
            ..Default::default()
        }));
        let perf_counters = Arc::new(EnginePerfCounters::default());
        let stroke_active = Arc::new(AtomicBool::new(false));
        let has_selection_cache = Arc::new(AtomicBool::new(false));
        let dropped_events = Arc::new(AtomicU64::new(0));
        let running = Arc::new(AtomicBool::new(true));

        // Create the GPU renderer (async — WASM WebGPU).
        let renderer = GpuRenderer::new_wasm(
            canvas,
            config.doc_width,
            config.doc_height,
            vram_budget,
            config.gpu_preferences,
        ).await?;

        let is_visual_target = true;
        let state = EngineCore::new(
            Some(renderer),
            None,
            is_visual_target,
            config,
            consumers,
            cmd_rx,
            event_tx,
            Arc::clone(&wake),
            hit_test.clone(),
            Arc::clone(&documents),
            Arc::clone(&gpu_pool_stats),
            Arc::clone(&diagnostics),
            Arc::clone(&perf_counters),
            Arc::clone(&stroke_active),
            Arc::clone(&has_selection_cache),
            Arc::clone(&dropped_events),
            #[cfg(test)]
            Arc::new(std::sync::atomic::AtomicU8::new(0)),
            Arc::clone(&running),
        );

        // Initialize diagnostics with adapter info.
        if let Some(ref r) = state.renderer.0 {
            let pool_stats = r.gpu_pool_stats();
            *gpu_pool_stats.write() = pool_stats;
            if let Ok(mut g) = diagnostics.lock() {
                g.ready = true;
                g.adapter_name = r.adapter_name().to_string();
                g.backend = crate::gpu::GPU_BACKEND_LABEL.to_string();
            }
        }

        let handle = Self {
            cmd_tx,
            event_rx,
            wake,
            hit_test,
            documents,
            retouch_session: Arc::new(Mutex::new(crate::tools::RetouchSession::default())),
            gpu_pool_stats,
            diagnostics,
            perf_counters,
            stroke_active,
            has_selection_cache,
            dropped_events,
            running,
            thread: Mutex::new(None),
            core: std::cell::RefCell::new(Some(Box::new(state))),
        };

        Ok((handle, producers))
    }

    /// WASM single-thread: drives one engine frame. Call from `requestAnimationFrame`.
    pub fn step(&self) -> bool {
        if let Some(core) = self.core.borrow_mut().as_mut() {
            core.step()
        } else {
            false
        }
    }
}