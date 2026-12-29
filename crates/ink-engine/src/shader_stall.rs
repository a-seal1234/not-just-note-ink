//! Reports shader pipelines that get compiled on the render thread.
//!
//! Every pipeline is meant to be ready before it is needed (`GpuRenderer::spawn_background_prewarm`).
//! One that is missing from the prewarm list still works, but the frame that first uses it freezes
//! until the compiler is done, usually under the pen. The host writes these reports to `engine.log`.

use std::cell::Cell;
#[cfg(target_arch = "wasm32")]
use web_time::Instant;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;

thread_local! {
    static IS_RENDER_THREAD: Cell<bool> = const { Cell::new(false) };
}

/// Pipelines compiled on a render thread so far, for tests.
#[cfg(test)]
static STALLS: std::sync::Mutex<Vec<&'static str>> = std::sync::Mutex::new(Vec::new());

/// Background prewarms that ran to the end, for tests.
#[cfg(test)]
pub(crate) static PREWARMS_DONE: std::sync::atomic::AtomicU32 =
    std::sync::atomic::AtomicU32::new(0);

/// Marks the calling thread as the one that draws frames.
pub(crate) fn mark_render_thread() {
    IS_RENDER_THREAD.with(|f| f.set(true));
}

/// Put at the start of a pipeline build. Reports it when dropped, if the render thread had to wait.
#[must_use]
pub(crate) fn compiling(label: &'static str) -> CompileScope {
    CompileScope {
        label,
        started: IS_RENDER_THREAD.with(Cell::get).then(Instant::now),
    }
}

pub(crate) struct CompileScope {
    label: &'static str,
    started: Option<Instant>,
}

impl Drop for CompileScope {
    fn drop(&mut self) {
        let Some(started) = self.started else {
            return;
        };
        let line = format!(
            "Shader '{}' was compiled while drawing, the canvas waited {:.0} ms",
            self.label,
            started.elapsed().as_secs_f64() * 1000.0
        );
        eprintln!("[ink-engine] {line}");
        crate::gpu_log::info(&line);
        #[cfg(test)]
        STALLS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(self.label);
    }
}

#[cfg(test)]
pub(crate) fn take_stalls() -> Vec<&'static str> {
    std::mem::take(&mut *STALLS.lock().unwrap_or_else(|e| e.into_inner()))
}
