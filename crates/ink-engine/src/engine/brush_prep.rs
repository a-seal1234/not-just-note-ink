//! Gets the selected brush ready before the pen touches down.
//!
//! Built-in tips and papers are generated on first use (tens of ms each), and so is the stroke
//! memory. Left to the first dab, all of that lands on the render thread in the middle of the
//! first stroke. Instead a worker generates the textures when a brush is picked, and the render
//! loop uploads them while nobody is drawing. A stroke that starts earlier still works: it
//! generates what is missing itself.

use super::EngineCore;
#[cfg(not(target_arch = "wasm32"))]
use crate::brush::procedural_tips::{cached_builtin_paper_mip_pyramid_r8, cached_builtin_tip_r8};
#[cfg(not(target_arch = "wasm32"))]
use crate::brush::NativeBrushConfig;
#[cfg(not(target_arch = "wasm32"))]
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

#[derive(Default)]
pub(super) struct BrushPrep {
    /// Texture set of the selected brush (0 = no brush yet).
    wanted: Arc<AtomicU64>,
    /// Texture set whose built-in textures are generated.
    generated: Arc<AtomicU64>,
    /// Texture set that is on the GPU.
    uploaded: u64,
    /// Idle trimming took the GPU copies back: prepare again once the pen returns.
    trimmed: bool,
}

/// Every tip and paper key the brush draws with, the dual brush included.
#[cfg(not(target_arch = "wasm32"))]
fn texture_keys(brush: &NativeBrushConfig) -> (Vec<String>, Vec<String>) {
    let mut tips = Vec::new();
    let mut papers = Vec::new();
    let mut add = |b: &NativeBrushConfig| {
        tips.extend(b.tip_key.iter().chain(&b.sub_tip_keys).cloned());
        papers.extend(
            b.paper_texture_key
                .iter()
                .chain(&b.surface_texture_id)
                .chain(&b.dual_surface_texture_id)
                .cloned(),
        );
    };
    add(brush);
    if let Some(second) = brush.build_secondary_brush_config() {
        add(&second);
    }
    tips.retain(|k| !k.is_empty());
    papers.retain(|k| !k.is_empty());
    (tips, papers)
}

impl EngineCore {
    /// Call when the brush changed. Does nothing while only its settings change (slider drags).
    #[cfg(target_arch = "wasm32")]
    pub(super) fn request_brush_prep(&mut self) {}

    /// Call when the brush changed. Does nothing while only its settings change (slider drags).
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn request_brush_prep(&mut self) {
        if !self.renderer.is_present() {
            return;
        }
        // A/B switch for the hatching profile.
        #[cfg(test)]
        if std::env::var_os("INK_PROF_NO_BRUSH_PREP").is_some() {
            return;
        }
        let (tips, papers) = texture_keys(&self.full_brush);
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        (&tips, &papers).hash(&mut hasher);
        let id = hasher.finish().max(1);
        if self.brush_prep.wanted.swap(id, Ordering::AcqRel) == id {
            return;
        }
        let wanted = Arc::clone(&self.brush_prep.wanted);
        let generated = Arc::clone(&self.brush_prep.generated);
        let wake = Arc::clone(&self.wake);
        rayon::spawn(move || {
            let is_current = || wanted.load(Ordering::Acquire) == id;
            // Every brush binds the default paper, textured or not.
            let _ = cached_builtin_paper_mip_pyramid_r8("default");
            for key in &tips {
                if !is_current() {
                    return;
                }
                let _ = cached_builtin_tip_r8(key);
            }
            for key in &papers {
                if !is_current() {
                    return;
                }
                let _ = cached_builtin_paper_mip_pyramid_r8(key);
            }
            if is_current() {
                generated.store(id, Ordering::Release);
                wake.wake();
            }
        });
    }

    /// Uploads the generated textures and allocates stroke memory, between strokes only.
    pub(super) fn finish_brush_prep_if_idle(&mut self) {
        let wanted = self.brush_prep.wanted.load(Ordering::Acquire);
        if wanted == self.brush_prep.uploaded
            || self.brush_prep.trimmed
            || wanted != self.brush_prep.generated.load(Ordering::Acquire)
            || self.is_any_stroke_active()
            || self.navigator.is_active()
            || !self.renderer.is_present()
            || self.documents.read().active_document().is_none()
        {
            return;
        }
        self.brush_prep.uploaded = wanted;
        self.renderer.prepare_brush(&self.full_brush);
    }

    /// The GPU copies are gone or outdated (custom texture uploaded, device rebuilt).
    pub(super) fn invalidate_brush_prep(&mut self) {
        self.brush_prep.uploaded = 0;
    }

    /// Idle trimming freed the brush memory. Wait for the pen before taking it again.
    pub(super) fn note_brush_memory_trimmed(&mut self) {
        self.brush_prep.uploaded = 0;
        self.brush_prep.trimmed = true;
    }

    /// The pen is near the canvas again.
    #[inline]
    pub(super) fn wake_brush_prep(&mut self) {
        self.brush_prep.trimmed = false;
    }
}
