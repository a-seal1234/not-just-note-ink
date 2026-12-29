//! Native GPU Instanced Brush Engine (`crates/ink-engine/src/brush/`).
//!
//! Full CSP-compatible stamp, multi-subTip, dual-brush, paper-grain, spray, and
//! watercolor wet-edge GPU engine backed by sparse `256×256` `Rgba16Float` stroke tiles.

pub mod config;
pub mod dynamics;
pub(crate) mod mipmap;
pub mod prng;
pub mod procedural_tips;
pub mod shaders;
pub mod sparse_stroke;
pub mod stroke_pages;
pub mod tip_cache;

pub use config::{
    BristleProfilePreset, BristleSettings, BrushDynamics, BrushRenderMode, CspAngleDynamicsMode,
    CspBlendTipsMode, CspBrushCombineMode, CspDualBrushConfig, CspPaperTextureMode,
    CspSensorConfig, CspSpraySettings, CspSubTipOrder, CspTipFlipMode, DualBrushCompositeMode,
    GrainMappingMode, ImpastoSettings, NativeBrushConfig, NaturalMixingMode, NaturalPaintSettings,
    RibbonRepeatMode,
};
pub(crate) use dynamics::evaluate_csp_sensor_channels;
pub use dynamics::{
    apply_color_dynamics, apply_color_dynamics_scaled, compute_csp_tilt_magnitude,
    compute_elliptical_step_distance, compute_gap_adjusted_alpha, compute_tilt_azimuth_rad, compute_tip_stamp_dimensions,
    evaluate_csp_sensor, resolve_dab_angle_rad, resolve_dab_angle_rad_independent,
    resolve_tip_flip_signs, select_sub_tip_index, CompiledSensorLuts, DabPaintTelemetry,
    GpuBrushDab, StrokeDabEmitter, MIN_DAB_HALF_PX,
};
pub use prng::{dab_hash_float, Xoshiro256StarStar};
pub use procedural_tips::{generate_builtin_paper_texture, generate_builtin_tip};
pub use sparse_stroke::{CommittedTileBatch, GpuBrushEngine};
pub use tip_cache::{
    downscale_tip_rgba8_for_upload, BrushTextureKind, GpuPaperTexture, GpuTipArray,
    TipCpuCacheSnapshot, TipTextureCache, MAX_TIP_UPLOAD_DIM,
};
