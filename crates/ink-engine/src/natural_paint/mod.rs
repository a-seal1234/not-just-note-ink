//! Phase 5 Full Physical Media & Painterly GPU Compute Engine (`crates/ink-engine/src/natural_paint/`).
//!
//! - [`pigment`]: 8-band spectral Kubelka-Munk + Saunderson + Linear sRGB <-> OKLab math
//!   (Rust + WGSL) and persistent GPU `BrushLoadBuffer` (`autoClean: true/false`).
//! - [`bristle_ribbon`]: Multi-strand physical bristle trajectory & ferrule profile simulator
//!   (`round`, `flat`, `filbert`, `fan`, `rake`, `knife`, `custom`, `BristleRibbon`, `BristleHybrid`).
//! - [`ribbon`]: Continuous UV-mapped ribbon mesh engine with miter/bevel corners, anti-bowtie guard,
//!   integer tile splitting, `subTips`, `isColorTip`/`isDualToneTip`, and Dual Brush ribbons.
//! - [`impasto`]: Sparse GPU `Rgba16Float` color + `R16Float` impasto heightfield + lazy
//!   `mixGroundColor` ground-layer pools with zero CPU `readPixels` during strokes.
//! - [`natural_paint`]: Complete GPU compute pipelines for zero-readback canvas pickup,
//!   multi-bristle capsule rasterization, dry-brush valley skipping, watercolor granulation,
//!   impasto accumulation, and standard CSP `colorMixing` `SpatialTipMixer` stamps.

pub mod bristle_ribbon;
pub mod impasto;
#[allow(clippy::module_inception)]
pub mod natural_paint;
pub mod pigment;
pub mod ribbon;

pub use bristle_ribbon::{BristleRibbonSimulator, GpuBristleCapsule};
pub use impasto::{
    CommittedNaturalPaintBatch, NaturalPaintCommitBegin, NaturalPaintTilePools,
};
pub use natural_paint::GpuNaturalPaintEngine;
pub use pigment::{
    composite_pigment_over_pixel, encode_pigment_over_white, linear_rgb_to_oklab, linear_to_srgb,
    merge_pigment_stroke_pixel, mix_oklab_srgb, mix_pigments_srgb, oklab_to_linear_rgb, spectral_state_to_srgb,
    srgb_to_linear, srgb_to_spectral_state, DirtyBrushGpuBank, GpuBristleSlot, GpuSpatialTipCell,
    MAX_BRISTLES, PIGMENT_STROKE_WGSL, PIGMENT_WGSL, SPECTRAL_STATE_SIZE, TOTAL_BRISTLE_SLOTS, UNDERBED_BANDS,
    UNDERBED_SLOT_BASE,
};
pub use ribbon::{
    collect_ribbon_touched_tiles, compute_ribbon_metrics, GpuRibbonPipeline, RibbonMeshBuilder,
    RibbonMetrics, RibbonVertex,
};
