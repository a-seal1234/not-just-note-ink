//! Complete Rust mirror of InkStudio's CSP-compatible `BrushSettings` types (`src/types/editor.ts`):
//! `CspSensorConfig`, `BrushDynamics`, `CspSpraySettings`, `CspDualBrushConfig`,
//! `CspPaperTextureMode` (all 9), `GrainMappingMode` (all 4), `CspBlendTipsMode` (all 3),
//! `CspBrushCombineMode` (all 32), `CspAngleDynamicsMode` (all 7), `CspSubTipOrder` (all 6),
//! `CspTipFlipMode` (all 3), `DualBrushCompositeMode` (all 12), and `NativeBrushConfig`.

use crate::stroke::{CspTaperSettings, StabilizerMode};
use crate::types::BrushParams;
use serde::{Deserialize, Serialize};

/// Per-parameter CSP multi-sensor dynamics (`CspSensorConfig`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CspSensorConfig {
    #[serde(default)]
    pub use_pressure: bool,
    #[serde(default)]
    pub pressure_min: f32,
    #[serde(default)]
    pub pressure_curve: Option<Vec<[f32; 2]>>,

    #[serde(default)]
    pub use_tilt: bool,
    #[serde(default)]
    pub tilt_min: f32,
    #[serde(default = "default_tilt_max")]
    pub tilt_max: f32,
    #[serde(default, alias = "invertTilt")]
    pub tilt_invert: bool,
    #[serde(default)]
    pub tilt_curve: Option<Vec<[f32; 2]>>,

    #[serde(default)]
    pub use_velocity: bool,
    #[serde(default)]
    pub velocity_min: f32,
    #[serde(default, alias = "invertVelocity")]
    pub velocity_invert: bool,
    #[serde(default)]
    pub velocity_curve: Option<Vec<[f32; 2]>>,

    #[serde(default)]
    pub use_random: bool,
    #[serde(default)]
    pub random_min: f32,

    #[serde(default)]
    pub use_distance: bool,
    #[serde(default)]
    pub distance_min: f32,
    #[serde(default = "default_distance_max")]
    pub distance_max_px: f32,
    #[serde(default, alias = "invertDistance")]
    pub distance_invert: bool,
}

fn default_tilt_max() -> f32 {
    1.0
}

fn default_distance_max() -> f32 {
    300.0
}

impl Default for CspSensorConfig {
    fn default() -> Self {
        Self {
            use_pressure: false,
            pressure_min: 0.0,
            pressure_curve: None,
            use_tilt: false,
            tilt_min: 0.0,
            tilt_max: default_tilt_max(),
            tilt_invert: false,
            tilt_curve: None,
            use_velocity: false,
            velocity_min: 0.0,
            velocity_invert: false,
            velocity_curve: None,
            use_random: false,
            random_min: 0.0,
            use_distance: false,
            distance_min: 0.0,
            distance_max_px: default_distance_max(),
            distance_invert: false,
        }
    }
}

impl CspSensorConfig {
    #[inline]
    pub fn is_any_enabled(&self) -> bool {
        self.use_pressure || self.use_tilt || self.use_velocity || self.use_random || self.use_distance
    }

    #[inline]
    pub fn is_any_enabled_channels(&self, skip_pressure: bool) -> bool {
        (!skip_pressure && self.use_pressure)
            || self.use_tilt
            || self.use_velocity
            || self.use_random
            || self.use_distance
    }
}

/// Which color the color dynamics change (`BrushDynamics::color_change_target`). The second color
/// is only visible with dual-tone tips.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ColorChangeTarget {
    #[default]
    Main,
    Sub,
    Both,
}

/// Multi-axis brush jitter & color dynamics (`BrushDynamics`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushDynamics {
    #[serde(default)]
    pub size_jitter: f32,
    #[serde(default)]
    pub angle_jitter: f32,
    #[serde(default)]
    pub roundness_jitter: f32,
    #[serde(default)]
    pub scatter: f32,
    #[serde(default)]
    pub scatter_both_axes: bool,
    #[serde(default = "default_count")]
    pub count: u32,
    #[serde(default)]
    pub flow_jitter: f32,
    #[serde(default)]
    pub color_jitter_enabled: bool,
    #[serde(default)]
    pub color_jitter_per_dab: bool,
    #[serde(default)]
    pub hue_jitter: f32,
    #[serde(default)]
    pub saturation_jitter: f32,
    #[serde(default)]
    pub luminance_jitter: f32,
    #[serde(default)]
    pub fg_bg_jitter: f32,
    #[serde(default)]
    pub temperature_jitter: f32,
    /// CSP `BrushHueChangeEffector`: scales the hue range per dab (pressure, tilt, speed, random).
    #[serde(default)]
    pub hue_jitter_sensor: Option<CspSensorConfig>,
    /// CSP `BrushSaturationChangeEffector`.
    #[serde(default)]
    pub saturation_jitter_sensor: Option<CspSensorConfig>,
    /// CSP `BrushValueChangeEffector`.
    #[serde(default)]
    pub luminance_jitter_sensor: Option<CspSensorConfig>,
    /// CSP `BrushSubColorEffector`: scales the main/sub color mix.
    #[serde(default)]
    pub fg_bg_jitter_sensor: Option<CspSensorConfig>,
    /// Fixed shifts from -1 to 1 (hue: 1 = 360°) that the channel's sensor scales; no randomness.
    #[serde(default)]
    pub hue_shift: f32,
    #[serde(default)]
    pub saturation_shift: f32,
    #[serde(default)]
    pub luminance_shift: f32,
    #[serde(default)]
    pub color_change_target: ColorChangeTarget,
    /// Random change `[sub color mix, hue, saturation, luminance]` drawn once per stroke, on top of
    /// the per-dab one.
    #[serde(default)]
    pub stroke_jitter: [f32; 4],
}

fn default_count() -> u32 {
    1
}

impl Default for BrushDynamics {
    fn default() -> Self {
        Self {
            size_jitter: 0.0,
            angle_jitter: 0.0,
            roundness_jitter: 0.0,
            scatter: 0.0,
            scatter_both_axes: false,
            count: 1,
            flow_jitter: 0.0,
            color_jitter_enabled: false,
            color_jitter_per_dab: false,
            hue_jitter: 0.0,
            saturation_jitter: 0.0,
            luminance_jitter: 0.0,
            fg_bg_jitter: 0.0,
            temperature_jitter: 0.0,
            hue_jitter_sensor: None,
            saturation_jitter_sensor: None,
            luminance_jitter_sensor: None,
            fg_bg_jitter_sensor: None,
            hue_shift: 0.0,
            saturation_shift: 0.0,
            luminance_shift: 0.0,
            color_change_target: ColorChangeTarget::Main,
            stroke_jitter: [0.0; 4],
        }
    }
}

/// Spraying Effect settings (`CspSpraySettings`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CspSpraySettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_spray_size")]
    pub particle_size: f32,
    #[serde(default = "default_true")]
    pub link_size: bool,
    #[serde(default = "default_spray_density")]
    pub density: f32,
    #[serde(default)]
    pub deviation: f32,
    #[serde(default)]
    pub direction: f32,
    #[serde(default)]
    pub direction_dynamics: CspAngleDynamicsMode,
    #[serde(default)]
    pub size_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub density_sensor: Option<CspSensorConfig>,
    /// Extra particle rotation from a sensor (full turn at 1.0), like the main `angle_sensor`.
    #[serde(default)]
    pub direction_sensor: Option<CspSensorConfig>,
    /// Random amount (0..1) for `direction_dynamics = random` (CSP `BrushRotationRandomInSpray`).
    /// `None` keeps the full ±180° of older payloads; `Some(0.0)` means no random turn.
    #[serde(default)]
    pub direction_random: Option<f32>,
}

fn default_spray_size() -> f32 {
    6.0
}
fn default_spray_density() -> f32 {
    3.0
}
fn default_true() -> bool {
    true
}

impl Default for CspSpraySettings {
    fn default() -> Self {
        Self {
            enabled: false,
            particle_size: 6.0,
            link_size: true,
            density: 3.0,
            deviation: 0.0,
            direction: 0.0,
            direction_dynamics: CspAngleDynamicsMode::Random,
            size_sensor: None,
            density_sensor: None,
            direction_sensor: None,
            direction_random: None,
        }
    }
}

/// All CSP Paper Texture blending modes (`CspPaperTextureMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CspPaperTextureMode {
    #[default]
    Subtract = 0,
    Multiply = 1,
    Compare = 2,
    Overlay = 3,
    Outline = 4,
    Normal = 5,
    ColorBurn = 6,
    LinearBurn = 7,
    Height = 8,
    ColorDodge = 9,
    HardMix = 10,
    /// Photoshop-style height: the texture is subtracted from the density times ten.
    HeightLinear = 11,
}

impl CspPaperTextureMode {
    #[inline]
    pub fn as_u32(self) -> u32 {
        self as u32
    }
}

/// All 4 paper grain projection modes (`GrainMappingMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum GrainMappingMode {
    #[default]
    CanvasLocked = 0,
    BrushAligned = 1,
    StrokeFlow = 2,
    RandomPerStroke = 3,
}

impl GrainMappingMode {
    #[inline]
    pub fn as_u32(self) -> u32 {
        self as u32
    }
}

/// Tip accumulation mode within a single stroke (`CspBlendTipsMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CspBlendTipsMode {
    #[default]
    Normal = 0,
    Darken = 1,
    Compare = 2,
}

/// Sub-tip cycling order (`CspSubTipOrder`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CspSubTipOrder {
    #[default]
    Sequential,
    Reverse,
    Random,
    RandomNoRepeat,
    Once,
    Direction,
}

/// Tip flip mode (`CspTipFlipMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CspTipFlipMode {
    #[default]
    None,
    Random,
    Alternate,
}

/// All 7 CSP tip rotation dynamics (`CspAngleDynamicsMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CspAngleDynamicsMode {
    #[default]
    None,
    InitialDirection,
    Direction,
    Tilt,
    Twist,
    Random,
    DirectionRandom,
}

/// All CSP Dual Brush composite modes (`DualBrushCompositeMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DualBrushCompositeMode {
    #[default]
    Multiply = 0,
    Darken = 1,
    Subtract = 2,
    CompareDensity = 3,
    LinearBurn = 4,
    ColorBurn = 5,
    Height = 6,
    Overlay = 7,
    Screen = 8,
    Lighten = 9,
    HardMix = 10,
    Normal = 11,
    AddGlow = 12,
    ColorDodge = 13,
    /// CSP "Height (Linear)": a dense second brush digs into the stroke, a faint one builds it up.
    HeightLinear = 14,
}

impl DualBrushCompositeMode {
    #[inline]
    pub fn as_u32(self) -> u32 {
        self as u32
    }
}

/// Stroke-to-layer combine mode (`brushCombineMode`: all 28 `BlendMode`s + special CSP modes).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CspBrushCombineMode {
    #[default]
    #[serde(alias = "pass-through")]
    Normal,
    Multiply,
    Screen,
    Overlay,
    Darken,
    Lighten,
    ColorDodge,
    ColorBurn,
    HardLight,
    SoftLight,
    Difference,
    Exclusion,
    Hue,
    Saturation,
    Color,
    Luminosity,
    LinearBurn,
    LinearDodge,
    AddGlow,
    #[serde(alias = "color-dodge-glow")]
    GlowDodge,
    VividLight,
    LinearLight,
    PinLight,
    HardMix,
    Subtract,
    Divide,
    DarkerColor,
    LighterColor,
    // Brush-only special modes
    Add,
    Behind,
    Clear,
    CompareDensity,
}

impl CspBrushCombineMode {
    /// Numeric code consumed by `TILE_COMMIT_COMPUTE_WGSL` & `LIVE_STROKE_MERGE_WGSL`.
    /// Codes `0..=27` match `blend_mode_to_code` in `compositor/shaders/blend_modes.rs` identically;
    /// `28..=31` are brush-only modes (`Add`, `Behind`, `Clear`, `CompareDensity`).
    pub fn as_u32(self) -> u32 {
        match self {
            Self::Normal => 0,
            Self::Multiply => 1,
            Self::Screen => 2,
            Self::Overlay => 3,
            Self::Darken => 4,
            Self::Lighten => 5,
            Self::ColorDodge => 6,
            Self::ColorBurn => 7,
            Self::HardLight => 8,
            Self::SoftLight => 9,
            Self::Difference => 10,
            Self::Exclusion => 11,
            Self::LinearBurn => 13,
            Self::AddGlow | Self::LinearDodge => 14,
            Self::GlowDodge => 15,
            Self::Divide => 16,
            Self::VividLight => 17,
            Self::LinearLight => 18,
            Self::PinLight => 19,
            Self::HardMix => 20,
            Self::Subtract => 21,
            Self::DarkerColor => 22,
            Self::LighterColor => 23,
            Self::Hue => 24,
            Self::Saturation => 25,
            Self::Color => 26,
            Self::Luminosity => 27,
            Self::Add => 28,
            Self::Behind => 29,
            Self::Clear => 30,
            Self::CompareDensity => 31,
        }
    }
}

/// Brush stroke rendering pipeline architecture (matching `BrushRenderMode` in `src/types/editor.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BrushRenderMode {
    /// Traditional discrete stamp/dab engine (and CSP ribbon/color-mixing stamps).
    #[default]
    Stamp,
    /// Continuous multi-bristle physical paint ribbons + GPU spatial pickup + impasto heightfield.
    BristleRibbon,
    /// Hybrid stamp texture + continuous multi-bristle ribbons + impasto relief.
    BristleHybrid,
}

/// Physical brush ferrule / tuft cross-section profile (`BristleProfilePreset`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BristleProfilePreset {
    #[default]
    Round,
    Flat,
    Filbert,
    Fan,
    Rake,
    Knife,
    Custom,
}

impl BristleProfilePreset {
    #[inline]
    pub const fn as_u32(self) -> u32 {
        match self {
            Self::Round => 0,
            Self::Flat => 1,
            Self::Filbert => 2,
            Self::Fan => 3,
            Self::Rake => 4,
            Self::Knife => 5,
            Self::Custom => 6,
        }
    }
}

/// Multi-bristle tuft geometry & spring stiffness settings (`BristleSettings`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BristleSettings {
    #[serde(default)]
    pub profile: BristleProfilePreset,
    /// Number of independent bristle strands (`4..=64`).
    #[serde(default = "default_bristle_count")]
    pub count: u32,
    /// Cohesive clumping factor (`0..=1`).
    #[serde(default = "default_bristle_clumping")]
    pub clumping: f32,
    /// Bristle spring stiffness (`0..=1`, higher = snaps faster to spine).
    #[serde(default = "default_bristle_stiffness")]
    pub stiffness: f32,
    /// Relative bristle length multiplier (`0.2..=2.0`).
    #[serde(default = "default_one")]
    pub length: f32,
    /// Pressure/tilt lateral splay expansion (`0..=1`).
    #[serde(default = "default_bristle_splay")]
    pub splay: f32,
    /// Per-strand jitter, thickness & length irregularity (`0..=1`).
    #[serde(default = "default_bristle_irregularity")]
    pub irregularity: f32,
    /// Paint mounding pushed toward outer edges of the brush (`0..=1`).
    #[serde(default = "default_bristle_edge_ridge")]
    pub edge_ridge: f32,
}

fn default_bristle_count() -> u32 {
    24
}
fn default_bristle_clumping() -> f32 {
    0.35
}
fn default_bristle_stiffness() -> f32 {
    0.55
}
fn default_bristle_splay() -> f32 {
    0.4
}
fn default_bristle_irregularity() -> f32 {
    0.3
}
fn default_bristle_edge_ridge() -> f32 {
    0.45
}

impl Default for BristleSettings {
    fn default() -> Self {
        Self {
            profile: BristleProfilePreset::Filbert,
            count: default_bristle_count(),
            clumping: default_bristle_clumping(),
            stiffness: default_bristle_stiffness(),
            length: 1.0,
            splay: default_bristle_splay(),
            irregularity: default_bristle_irregularity(),
            edge_ridge: default_bristle_edge_ridge(),
        }
    }
}

/// Physical wet paint mixing behavior (`NaturalMixingMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NaturalMixingMode {
    #[default]
    Blend,
    RunningColor,
    Smear,
    ImpastoMix,
}

impl NaturalMixingMode {
    #[inline]
    pub const fn as_u32(self) -> u32 {
        match self {
            Self::Blend => 0,
            Self::RunningColor => 1,
            Self::Smear => 2,
            Self::ImpastoMix => 3,
        }
    }
}

/// Real-time paint physics, pickup, depletion, dry-brush & granulation (`NaturalPaintSettings`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NaturalPaintSettings {
    #[serde(default)]
    pub enabled: bool,
    /// Enables independent per-bristle (4..64) spatial pickup & pigment contamination.
    #[serde(default = "default_true")]
    pub spatial_mixing: bool,
    /// Subtractive Kubelka-Munk spectral pigment blending strength (`0..=1`).
    #[serde(default = "default_pigment_strength")]
    pub pigment_mixing_strength: f32,
    /// Initial paint reservoir load (`0..=1`).
    #[serde(default = "default_paint_load")]
    pub paint_load: f32,
    /// Paint depletion rate along stroke distance (`0..=1`).
    #[serde(default = "default_depletion_rate")]
    pub depletion_rate: f32,
    /// Canvas paint wetness / pickup ease (`0..=1`).
    #[serde(default = "default_wetness")]
    pub wetness: f32,
    /// Paint body viscosity (`0..=1`, higher = stiffer impasto & slower lateral bleed).
    #[serde(default = "default_viscosity")]
    pub viscosity: f32,
    /// Whether the brush reloads clean foreground color on every new stroke (`false` = dirty brush persists!).
    #[serde(default = "default_true")]
    pub auto_clean: bool,
    /// Extra pigment release / canvas penetration driven by stylus pressure (`0..=1`).
    #[serde(default = "default_charge_per_pressure")]
    pub charge_per_pressure: f32,
    /// Dry-brush surface peak skipping threshold (`0..=1`).
    #[serde(default)]
    pub dry_brush: f32,
    /// Watercolor pigment settling into paper heightfield valleys (`0..=1`).
    #[serde(default)]
    pub granulation: f32,
    /// Surface heightfield penetration curve exponent (`0.3..=3.0`).
    #[serde(default = "default_one")]
    pub penetration_curve: f32,
    /// Optional custom surface heightfield penetration spline control points (`[[x, y], ...]`).
    #[serde(default)]
    pub penetration_curve_points: Option<Vec<[f32; 2]>>,
}

fn default_pigment_strength() -> f32 {
    0.85
}
fn default_paint_load() -> f32 {
    0.85
}
fn default_depletion_rate() -> f32 {
    0.25
}
fn default_wetness() -> f32 {
    0.45
}
fn default_viscosity() -> f32 {
    0.5
}
fn default_charge_per_pressure() -> f32 {
    0.5
}

impl Default for NaturalPaintSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            spatial_mixing: true,
            pigment_mixing_strength: default_pigment_strength(),
            paint_load: default_paint_load(),
            depletion_rate: default_depletion_rate(),
            wetness: default_wetness(),
            viscosity: default_viscosity(),
            auto_clean: true,
            charge_per_pressure: default_charge_per_pressure(),
            dry_brush: 0.0,
            granulation: 0.0,
            penetration_curve: 1.0,
            penetration_curve_points: None,
        }
    }
}

/// Persistent 3D impasto heightfield & directional relief lighting settings (`ImpastoSettings`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpastoSettings {
    #[serde(default)]
    pub enabled: bool,
    /// Paint buildup thickness / relief depth (`0..=1.5`).
    #[serde(default = "default_impasto_depth")]
    pub depth: f32,
    /// Groove crown & trough modulation along bristle strands (`0..=1`).
    #[serde(default = "default_impasto_bristle_relief")]
    pub bristle_relief: f32,
    /// Blinn-Phong wet oil specular gloss (`0..=1`).
    #[serde(default = "default_impasto_gloss")]
    pub gloss: f32,
    /// Directional Sobel normal & diffuse relief contrast (`0..=2.0`).
    #[serde(default = "default_impasto_relief_contrast")]
    pub relief_contrast: f32,
    /// Light azimuth in degrees (`0..=360`, default 315° top-left).
    #[serde(default = "default_impasto_azimuth")]
    pub light_azimuth: f32,
    /// Light elevation in degrees (`5..=88`, default 50°).
    #[serde(default = "default_impasto_elevation")]
    pub light_elevation: f32,
}

fn default_impasto_depth() -> f32 {
    0.72
}
fn default_impasto_bristle_relief() -> f32 {
    0.78
}
fn default_impasto_gloss() -> f32 {
    0.42
}
fn default_impasto_relief_contrast() -> f32 {
    1.15
}
fn default_impasto_azimuth() -> f32 {
    315.0
}
fn default_impasto_elevation() -> f32 {
    50.0
}

impl Default for ImpastoSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            depth: default_impasto_depth(),
            bristle_relief: default_impasto_bristle_relief(),
            gloss: default_impasto_gloss(),
            relief_contrast: default_impasto_relief_contrast(),
            light_azimuth: default_impasto_azimuth(),
            light_elevation: default_impasto_elevation(),
        }
    }
}

/// Ribbon UV tiling repeat mode (`'repeat' | 'reverse' | 'once'`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RibbonRepeatMode {
    #[default]
    Repeat,
    Reverse,
    Once,
}

/// Paper texture of the second brush (`CspDualBrushConfig::paper`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DualBrushPaper {
    pub texture_key: Option<String>,
    pub density: f32,
    pub density_sensor: Option<CspSensorConfig>,
    pub mode: CspPaperTextureMode,
    pub mapping_mode: GrainMappingMode,
    pub scale: f32,
    pub rotate: f32,
    pub brightness: f32,
    pub contrast: f32,
    pub invert: bool,
    pub apply_each_plot: bool,
    pub emphasize_density: bool,
}

impl Default for DualBrushPaper {
    fn default() -> Self {
        Self {
            texture_key: None,
            density: 0.0,
            density_sensor: None,
            mode: CspPaperTextureMode::Normal,
            mapping_mode: GrainMappingMode::CanvasLocked,
            scale: 1.0,
            rotate: 0.0,
            brightness: 0.0,
            contrast: 0.0,
            invert: false,
            apply_each_plot: false,
            emphasize_density: false,
        }
    }
}

/// Secondary Dual Brush configuration (`CspDualBrushConfig`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CspDualBrushConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, alias = "compositeMode")]
    pub combine_mode: DualBrushCompositeMode,
    #[serde(default = "default_dual_size")]
    pub size: f32,
    #[serde(default = "default_true", alias = "linkSizeWithMain")]
    pub link_size: bool,
    #[serde(default = "default_one")]
    pub size_ratio: f32,
    #[serde(default = "default_spacing")]
    pub spacing: f32,
    #[serde(default = "default_hardness")]
    pub hardness: f32,
    #[serde(default = "default_one")]
    pub thickness: f32,
    #[serde(default)]
    pub thickness_vertical: bool,
    #[serde(default)]
    pub angle: f32,
    #[serde(default)]
    pub angle_dynamics: CspAngleDynamicsMode,
    #[serde(default)]
    pub rotation_random_scale: f32,
    #[serde(default)]
    pub flip_h: CspTipFlipMode,
    #[serde(default)]
    pub flip_v: CspTipFlipMode,
    #[serde(default = "default_one")]
    pub density: f32,
    #[serde(default)]
    pub adjust_density_by_gap: bool,
    #[serde(default)]
    pub scatter: f32,
    #[serde(default)]
    pub sub_tip_order: CspSubTipOrder,
    /// Content hash or built-in procedural tip key (`"tip:..."` / `"pro:..."` / sha/fnv hash).
    #[serde(default)]
    pub tip_key: Option<String>,
    #[serde(default)]
    pub sub_tip_keys: Vec<String>,
    #[serde(default)]
    pub size_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub density_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub thickness_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub angle_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub interval_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub opacity_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub dynamics: Option<BrushDynamics>,
    #[serde(default)]
    pub spray: Option<CspSpraySettings>,
    #[serde(default)]
    pub is_ribbon: bool,
    #[serde(default)]
    pub ribbon_repeat_mode: RibbonRepeatMode,
    /// CSP "Apply RGB value": the second brush blends its color into the stroke with
    /// `combine_mode` and leaves the stroke's opacity alone.
    #[serde(default)]
    pub blend_color: bool,
    /// Anti-aliasing of the second brush (`None` = same as the main brush).
    #[serde(default)]
    pub anti_alias: Option<u8>,
    #[serde(default)]
    pub blend_tips_mode: CspBlendTipsMode,
    #[serde(default)]
    pub is_color_tip: bool,
    #[serde(default)]
    pub is_dual_tone_tip: bool,
    #[serde(default)]
    pub paper: Option<DualBrushPaper>,
}

fn default_dual_size() -> f32 {
    24.0
}
fn default_one() -> f32 {
    1.0
}
fn default_spacing() -> f32 {
    0.15
}
fn default_hardness() -> f32 {
    0.8
}

impl Default for CspDualBrushConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            combine_mode: DualBrushCompositeMode::Multiply,
            size: 24.0,
            link_size: true,
            size_ratio: 1.0,
            spacing: 0.15,
            hardness: 0.8,
            thickness: 1.0,
            thickness_vertical: false,
            angle: 0.0,
            angle_dynamics: CspAngleDynamicsMode::None,
            rotation_random_scale: 0.0,
            flip_h: CspTipFlipMode::None,
            flip_v: CspTipFlipMode::None,
            density: 1.0,
            adjust_density_by_gap: false,
            scatter: 0.0,
            sub_tip_order: CspSubTipOrder::Sequential,
            tip_key: None,
            sub_tip_keys: Vec::new(),
            size_sensor: None,
            density_sensor: None,
            thickness_sensor: None,
            angle_sensor: None,
            interval_sensor: None,
            opacity_sensor: None,
            dynamics: None,
            spray: None,
            is_ribbon: false,
            ribbon_repeat_mode: RibbonRepeatMode::Repeat,
            blend_color: false,
            anti_alias: None,
            blend_tips_mode: CspBlendTipsMode::Normal,
            is_color_tip: false,
            is_dual_tone_tip: false,
            paper: None,
        }
    }
}

/// Complete native brush configuration synced from React `BrushSettings` + active FG/BG colors.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBrushConfig {
    /// Active foreground RGB (`0..=1`).
    #[serde(default = "default_fg")]
    pub fg_color: [f32; 3],
    /// Active background / sub RGB (`0..=1`, used for dual-tone tips & FG/BG color jitter).
    #[serde(default = "default_bg")]
    pub bg_color: [f32; 3],

    #[serde(default = "default_size")]
    pub size: f32,
    #[serde(default = "default_min_size")]
    pub min_size_factor: f32,
    #[serde(default = "default_one")]
    pub opacity: f32,
    #[serde(default = "default_one")]
    pub flow: f32,
    #[serde(default = "default_one")]
    pub brush_density: f32,
    #[serde(default)]
    pub adjust_density_by_gap: bool,
    /// Paint by Clip Studio rules (imported brushes): no added pointed start, opacity is only the
    /// ceiling of the stroke, and textured tips keep their grays at every anti-aliasing level.
    #[serde(default)]
    pub csp_rules: bool,
    #[serde(default = "default_one")]
    pub hardness: f32,
    /// `0` = crisp 1-bit binary manga inking, `1` = weak AA, `2` = medium AA, `3` = strong AA.
    #[serde(default = "default_aa")]
    pub anti_alias: u8,
    #[serde(default = "default_spacing")]
    pub spacing: f32,
    #[serde(default)]
    pub stabilization: f32,
    /// Optional stabilizer mode (`weighted-ema` default, or `pull-string` "Lazy Mouse").
    #[serde(default)]
    pub stabilizer_mode: StabilizerMode,
    /// Optional explicit Pull-String ("Lazy Mouse") radius in screen pixels (`0` = derive from `stabilization`).
    #[serde(default)]
    pub pull_string_radius: f32,
    #[serde(default)]
    pub sharp_corners: bool,
    #[serde(default)]
    pub post_correction: u8,
    #[serde(default = "default_true")]
    pub smoothing: bool,
    #[serde(default = "default_true")]
    pub use_pressure: bool,
    #[serde(default)]
    pub use_tilt: bool,
    #[serde(default = "default_one")]
    pub tilt_scale: f32,
    #[serde(default = "default_one")]
    pub pressure_curve_gamma: f32,
    #[serde(default)]
    pub pressure_curve: Option<Vec<[f32; 2]>>,
    /// Per-pen 1-Euro pressure jitter smoothing (`0.0..=1.0`, default `0.35`).
    #[serde(default = "default_pressure_smoothing")]
    pub pressure_smoothing: f32,
    /// Per-pen light-pressure activation threshold / deadzone (`0.0..=0.95`, default `0.0`).
    #[serde(default)]
    pub pressure_input_min: f32,
    /// Per-pen full-pressure saturation ceiling (`0.05..=1.0`, default `1.0`).
    #[serde(default = "default_one")]
    pub pressure_input_max: f32,
    /// When `true`, bypass the app-wide Global Pen Pressure Curve and map raw stylus pressure
    /// directly through this pen's own sensitivity settings.
    #[serde(default)]
    pub ignore_global_pressure_curve: bool,

    // Eraser & transparent ink
    #[serde(default)]
    pub is_eraser: bool,
    #[serde(default)]
    pub is_transparent_ink: bool,
    #[serde(default)]
    pub is_bg_eraser: bool,
    #[serde(default)]
    pub enable_flick_taper: bool,

    // Tip shape & multi-tip
    /// Content hash or built-in procedural tip key. `None` = analytical round/elliptical tip.
    #[serde(default)]
    pub tip_key: Option<String>,
    /// Optional ordered list of sub-tip keys (content hashes or built-in procedural keys).
    #[serde(default)]
    pub sub_tip_keys: Vec<String>,
    #[serde(default)]
    pub sub_tip_order: CspSubTipOrder,
    #[serde(default)]
    pub is_color_tip: bool,
    #[serde(default)]
    pub is_dual_tone_tip: bool,
    #[serde(default = "default_one")]
    pub thickness: f32,
    #[serde(default)]
    pub thickness_vertical: bool,
    #[serde(default)]
    pub custom_tip_angle: f32,
    #[serde(default)]
    pub custom_tip_angle_dynamics: CspAngleDynamicsMode,
    #[serde(default)]
    pub custom_tip_rotation_random_scale: f32,
    #[serde(default)]
    pub flip_h: CspTipFlipMode,
    #[serde(default)]
    pub flip_v: CspTipFlipMode,

    // Blending & Combine modes
    #[serde(default)]
    pub blend_tips_mode: CspBlendTipsMode,
    #[serde(default)]
    pub brush_combine_mode: CspBrushCombineMode,

    // Paper Grain / Surface Texture
    #[serde(default)]
    pub paper_texture_key: Option<String>,
    #[serde(default)]
    pub surface_texture_id: Option<String>,
    #[serde(default)]
    pub grain: f32,
    #[serde(default)]
    pub texture_density: f32,
    #[serde(default)]
    pub paper_texture_mode: CspPaperTextureMode,
    #[serde(default)]
    pub grain_mapping_mode: GrainMappingMode,
    #[serde(default = "default_one")]
    pub paper_texture_scale: f32,
    #[serde(default)]
    pub paper_texture_rotate: f32,
    #[serde(default)]
    pub paper_texture_offset_x: f32,
    #[serde(default)]
    pub paper_texture_offset_y: f32,
    #[serde(default)]
    pub paper_texture_brightness: f32,
    #[serde(default)]
    pub paper_texture_contrast: f32,
    #[serde(default, alias = "paperTextureInverted")]
    pub paper_texture_invert: bool,
    #[serde(default = "default_true")]
    pub paper_texture_apply_each_plot: bool,
    #[serde(default, alias = "paperTextureEmphasizeDensity")]
    pub emphasize_density: bool,

    // Watercolor Wet Edge
    #[serde(default)]
    pub wet_edge: f32,
    #[serde(default = "default_wet_radius")]
    pub wet_edge_radius: f32,
    #[serde(default = "default_one")]
    pub wet_edge_alpha_power: f32,
    #[serde(default = "default_one")]
    pub wet_edge_value_power: f32,

    // Multi-sensor dynamics
    #[serde(default)]
    pub size_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub opacity_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub density_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub thickness_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub interval_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub angle_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub texture_density_sensor: Option<CspSensorConfig>,

    #[serde(default)]
    pub dynamics: BrushDynamics,
    #[serde(default)]
    pub spray: Option<CspSpraySettings>,
    #[serde(default)]
    pub taper: Option<CspTaperSettings>,
    #[serde(default)]
    pub dual_brush: bool,
    #[serde(default)]
    pub dual_brush_config: Option<CspDualBrushConfig>,

    // Phase 5: Natural Paint, Pigment Mixing, Ribbon, Multi-Bristle & Impasto
    /// Brush preset identifier (keying persistent dirty GPU `BrushLoadBuffer` when `autoClean == false`).
    #[serde(default, alias = "preset")]
    pub preset_key: Option<String>,
    #[serde(default)]
    pub render_mode: BrushRenderMode,
    #[serde(default)]
    pub is_ribbon: bool,
    #[serde(default)]
    pub ribbon_repeat_mode: RibbonRepeatMode,
    #[serde(default)]
    pub color_mixing: bool,
    #[serde(default)]
    pub perceptual_mixing: bool,
    #[serde(default = "default_paint_amount")]
    pub amount_of_paint: f32,
    #[serde(default = "default_paint_amount")]
    pub density_of_paint: f32,
    #[serde(default = "default_color_stretch")]
    pub color_stretch: f32,
    #[serde(default)]
    pub mix_ground_color: bool,
    #[serde(default)]
    pub use_blur: bool,
    #[serde(default)]
    pub blur_strength: f32,
    #[serde(default)]
    pub mixing_mode: NaturalMixingMode,
    #[serde(default)]
    pub amount_of_paint_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub density_of_paint_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub color_stretch_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub bristle_splay_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub paint_load_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub grain_penetration_sensor: Option<CspSensorConfig>,
    #[serde(default)]
    pub dual_surface_texture_id: Option<String>,
    #[serde(default)]
    pub dual_grain_depth: f32,
    #[serde(default)]
    pub bristle: Option<BristleSettings>,
    #[serde(default)]
    pub natural_paint: Option<NaturalPaintSettings>,
    #[serde(default)]
    pub impasto: Option<ImpastoSettings>,
    /// Internal marker set by `build_secondary_brush_config`:
    /// `(primary_base_size, dual_link_size, dual_has_own_size_sensor)`.
    #[serde(skip)]
    pub(crate) secondary_size_mode: Option<(f32, bool, bool)>,
}

fn default_paint_amount() -> f32 {
    0.85
}
fn default_color_stretch() -> f32 {
    0.35
}

fn default_fg() -> [f32; 3] {
    [0.05, 0.05, 0.05]
}
fn default_bg() -> [f32; 3] {
    [1.0, 1.0, 1.0]
}
fn default_size() -> f32 {
    16.0
}
fn default_min_size() -> f32 {
    0.05
}
fn default_aa() -> u8 {
    2
}
fn default_wet_radius() -> f32 {
    3.0
}
fn default_pressure_smoothing() -> f32 {
    0.35
}

impl Default for NativeBrushConfig {
    fn default() -> Self {
        Self {
            fg_color: default_fg(),
            bg_color: default_bg(),
            size: 16.0,
            min_size_factor: 0.05,
            opacity: 1.0,
            flow: 1.0,
            brush_density: 1.0,
            adjust_density_by_gap: false,
            csp_rules: false,
            hardness: 0.9,
            anti_alias: 2,
            spacing: 0.1,
            stabilization: 0.0,
            stabilizer_mode: StabilizerMode::WeightedEma,
            pull_string_radius: 0.0,
            sharp_corners: false,
            post_correction: 0,
            smoothing: true,
            use_pressure: true,
            use_tilt: false,
            tilt_scale: 1.0,
            pressure_curve_gamma: 1.0,
            pressure_curve: None,
            pressure_smoothing: default_pressure_smoothing(),
            pressure_input_min: 0.0,
            pressure_input_max: 1.0,
            ignore_global_pressure_curve: false,
            is_eraser: false,
            is_transparent_ink: false,
            is_bg_eraser: false,
            enable_flick_taper: false,
            tip_key: None,
            sub_tip_keys: Vec::new(),
            sub_tip_order: CspSubTipOrder::Sequential,
            is_color_tip: false,
            is_dual_tone_tip: false,
            thickness: 1.0,
            thickness_vertical: false,
            custom_tip_angle: 0.0,
            custom_tip_angle_dynamics: CspAngleDynamicsMode::None,
            custom_tip_rotation_random_scale: 0.0,
            flip_h: CspTipFlipMode::None,
            flip_v: CspTipFlipMode::None,
            blend_tips_mode: CspBlendTipsMode::Normal,
            brush_combine_mode: CspBrushCombineMode::Normal,
            paper_texture_key: None,
            surface_texture_id: None,
            grain: 0.0,
            texture_density: 0.0,
            paper_texture_mode: CspPaperTextureMode::Subtract,
            grain_mapping_mode: GrainMappingMode::CanvasLocked,
            paper_texture_scale: 1.0,
            paper_texture_rotate: 0.0,
            paper_texture_offset_x: 0.0,
            paper_texture_offset_y: 0.0,
            paper_texture_brightness: 0.0,
            paper_texture_contrast: 0.0,
            paper_texture_invert: false,
            paper_texture_apply_each_plot: true,
            emphasize_density: false,
            wet_edge: 0.0,
            wet_edge_radius: 3.0,
            wet_edge_alpha_power: 1.0,
            wet_edge_value_power: 1.0,
            size_sensor: None,
            opacity_sensor: None,
            density_sensor: None,
            thickness_sensor: None,
            interval_sensor: None,
            angle_sensor: None,
            texture_density_sensor: None,
            dynamics: BrushDynamics::default(),
            spray: None,
            taper: None,
            dual_brush: false,
            dual_brush_config: None,
            preset_key: None,
            render_mode: BrushRenderMode::Stamp,
            is_ribbon: false,
            ribbon_repeat_mode: RibbonRepeatMode::Repeat,
            color_mixing: false,
            perceptual_mixing: false,
            amount_of_paint: default_paint_amount(),
            density_of_paint: default_paint_amount(),
            color_stretch: default_color_stretch(),
            mix_ground_color: false,
            use_blur: false,
            blur_strength: 0.0,
            mixing_mode: NaturalMixingMode::Blend,
            amount_of_paint_sensor: None,
            density_of_paint_sensor: None,
            color_stretch_sensor: None,
            bristle_splay_sensor: None,
            paint_load_sensor: None,
            grain_penetration_sensor: None,
            dual_surface_texture_id: None,
            dual_grain_depth: 0.0,
            bristle: None,
            natural_paint: None,
            impasto: None,
            secondary_size_mode: None,
        }
    }
}

impl NativeBrushConfig {
    /// Builds a `NativeBrushConfig` from the compact Phase 1–3 [`BrushParams`].
    pub fn from_basic_params(p: &BrushParams) -> Self {
        Self {
            fg_color: [p.color[0], p.color[1], p.color[2]],
            size: p.size.clamp(0.5, 2000.0),
            min_size_factor: p.min_size_ratio.clamp(0.0, 1.0),
            opacity: p.opacity.clamp(0.01, 1.0),
            flow: 1.0,
            brush_density: 1.0,
            hardness: p.hardness.clamp(0.0, 1.0),
            spacing: p.spacing.clamp(0.02, 2.0),
            use_pressure: p.use_pressure_size,
            opacity_sensor: if p.use_pressure_opacity {
                Some(CspSensorConfig {
                    use_pressure: true,
                    pressure_min: 0.1,
                    ..Default::default()
                })
            } else {
                None
            },
            is_eraser: p.is_eraser,
            ..Default::default()
        }
    }

    /// Effective paper grain strength (`0..=1`), honoring either `texture_density` or `grain`.
    #[inline]
    pub fn effective_grain_strength(&self) -> f32 {
        self.texture_density.max(self.grain).clamp(0.0, 1.0)
    }

    /// True when pressure must not drive opacity, density and the other sensors. In InkStudio one
    /// switch turns pressure off for all of them; in CSP it belongs to the size alone and every
    /// other setting has its own.
    #[inline]
    pub fn sensors_skip_pressure(&self) -> bool {
        !self.use_pressure && !self.csp_rules
    }

    /// Dab spacing as a fraction of the diameter. CSP brushes count on gaps down to 1 % because a
    /// faint tip builds up its density from them.
    #[inline]
    pub fn effective_spacing(&self) -> f32 {
        let min = if self.csp_rules { 0.01 } else { 0.02 };
        self.spacing.clamp(min, 4.0)
    }

    /// Anti-aliasing level the rasterizer uses. Levels 0 and 1 sharpen a textured tip to (almost)
    /// black and white; Clip Studio only does that to its own round tip.
    #[inline]
    pub fn raster_anti_alias(&self) -> u8 {
        let level = self.anti_alias.min(3);
        let textured = self.tip_key.is_some() || !self.sub_tip_keys.is_empty();
        if self.csp_rules && textured {
            level.max(2)
        } else {
            level
        }
    }

    /// Resolves this pen's effective pressure curve points (`pressure_curve` preferred, falling
    /// back to `size_sensor.pressure_curve` when present with >= 2 points).
    #[inline]
    pub fn effective_pressure_curve(&self) -> Option<&[[f32; 2]]> {
        if let Some(ref pts) = self.pressure_curve {
            if pts.len() >= 2 {
                return Some(pts.as_slice());
            }
        }
        self.size_sensor
            .as_ref()
            .and_then(|s| s.pressure_curve.as_deref())
            .filter(|pts| pts.len() >= 2)
    }

    /// True if Dual Brush secondary pass is active.
    #[inline]
    pub fn is_dual_brush_active(&self) -> bool {
        self.dual_brush
            && self
                .dual_brush_config
                .as_ref()
                .map(|c| c.enabled)
                .unwrap_or(false)
    }

    /// True if stroke behaves as an eraser (`is_eraser`, `is_transparent_ink`, or `Clear` combine mode).
    #[inline]
    pub fn is_effective_eraser(&self) -> bool {
        self.is_eraser
            || self.is_transparent_ink
            || self.brush_combine_mode == CspBrushCombineMode::Clear
    }

    /// True if this brush runs on the Phase 5 Natural Paint / Multi-Bristle / Impasto GPU compute engine
    /// (exact parity with `isNaturalPaintBrush()` in InkStudio).
    #[inline]
    pub fn is_natural_paint_brush(&self) -> bool {
        if self.is_effective_eraser() {
            return false;
        }
        matches!(
            self.render_mode,
            BrushRenderMode::BristleRibbon | BrushRenderMode::BristleHybrid
        ) || self.natural_paint.as_ref().is_some_and(|n| n.enabled)
            || self.impasto.is_some_and(|i| i.enabled)
    }

    /// True if this brush uses the continuous UV-mapped Ribbon mesh engine.
    #[inline]
    pub fn is_ribbon_brush(&self) -> bool {
        self.is_ribbon
            && !self.is_natural_paint_brush()
            && !self.spray.as_ref().is_some_and(|s| s.enabled)
    }

    /// True if this brush uses the Phase 5 GPU Compute Color-Mixing Stamp engine
    /// (non-bristle CSP watercolor / oil blender / smear / running-color brushes).
    #[inline]
    pub fn is_color_mixing_stamp_brush(&self) -> bool {
        !self.is_natural_paint_brush() && !self.is_effective_eraser() && self.color_mixing
    }

    /// Returns the active [`crate::document::ImpastoLayerLight`] when impasto relief is enabled.
    #[inline]
    pub fn impasto_layer_light(&self) -> Option<crate::document::ImpastoLayerLight> {
        let imp = self.impasto?;
        if !imp.enabled {
            return None;
        }
        Some(crate::document::ImpastoLayerLight {
            enabled: true,
            depth: imp.depth,
            gloss: imp.gloss,
            relief_contrast: imp.relief_contrast,
            light_azimuth: imp.light_azimuth,
            light_elevation: imp.light_elevation,
        })
    }

    /// Makes this stroke use the relief lighting a layer already established.
    ///
    /// Impasto relief is lit per *layer* at composite time (the stored heightfield is brush-agnostic),
    /// so every stroke on a layer is shaded with one shared light. Without this, each new stroke
    /// overwrote the layer light with the active brush's depth / gloss / contrast / angle and thereby
    /// re-lit all previously painted strokes, which made old paint change its texture whenever the
    /// brush was switched. Only the *lighting* fields are replaced: `enabled` and `bristle_relief`
    /// (the part that shapes how this brush deposits height) are left untouched, so the brush still
    /// paints exactly the same relief.
    ///
    /// No-op (returns `false`) when the brush has no active impasto or the layer light is switched
    /// off / flat, in which case adopting it would make this brush's relief invisible.
    pub fn adopt_layer_impasto_light(&mut self, light: &crate::document::ImpastoLayerLight) -> bool {
        if !light.enabled || light.depth <= 0.001 || light.relief_contrast <= 0.001 {
            return false;
        }
        let Some(imp) = self.impasto.as_mut() else {
            return false;
        };
        if !imp.enabled {
            return false;
        }
        imp.depth = light.depth;
        imp.gloss = light.gloss;
        imp.relief_contrast = light.relief_contrast;
        imp.light_azimuth = light.light_azimuth;
        imp.light_elevation = light.light_elevation;
        true
    }

    /// Pigment mixing strength (`0..=1`): 0 when Color Blending is "Regular" (`perceptual_mixing`
    /// off), else the brush's Pigment Strength, also for brushes without the bristle engine.
    #[inline]
    pub fn effective_pigment_strength(&self) -> f32 {
        if !self.perceptual_mixing {
            return 0.0;
        }
        self.natural_paint
            .as_ref()
            .map_or(0.85, |np| np.pigment_mixing_strength.clamp(0.0, 1.0))
    }

    /// Pigment strength for merging an ordinary (stamp or ribbon) stroke into its layer: 0 when it
    /// erases or uses a blend mode, which is not paint on paint. Bristle and Color Mixing brushes
    /// mix while painting and never reach this merge.
    pub fn stroke_pigment_strength(&self) -> f32 {
        let lays_paint = matches!(
            self.brush_combine_mode,
            CspBrushCombineMode::Normal
                | CspBrushCombineMode::Behind
                | CspBrushCombineMode::CompareDensity
        );
        if !lays_paint || self.is_eraser || self.is_transparent_ink || self.is_bg_eraser {
            return 0.0;
        }
        self.effective_pigment_strength()
    }

    /// Resolves the secondary brush configuration for Dual Brush rendering (exact parity with `DualBrushEngine.ts`).
    pub fn build_secondary_brush_config(&self) -> Option<NativeBrushConfig> {
        if !self.is_dual_brush_active() {
            return None;
        }
        let dual = self.dual_brush_config.as_ref()?;
        let sec_size = if dual.link_size {
            (self.size * dual.size_ratio.clamp(0.05, 8.0)).clamp(0.5, 2000.0)
        } else {
            dual.size.clamp(0.5, 2000.0)
        };
        let mut dyn_cfg = dual.dynamics.clone().unwrap_or_default();
        if dyn_cfg.scatter <= 0.0001 && dual.scatter > 0.0001 {
            dyn_cfg.scatter = dual.scatter;
        }
        let has_own_size_sensor = dual.size_sensor.is_some();
        let paper = dual.paper.clone().unwrap_or_default();
        Some(NativeBrushConfig {
            // Preserve primary foreground/background RGB so Screen/Lighten/Normal additive dual
            // modes paint with the active brush color instead of a pure-white halo!
            fg_color: self.fg_color,
            bg_color: self.bg_color,
            size: sec_size,
            min_size_factor: self.min_size_factor,
            opacity: 1.0,
            flow: 1.0,
            brush_density: dual.density.clamp(0.01, 1.0),
            adjust_density_by_gap: dual.adjust_density_by_gap,
            hardness: dual.hardness.clamp(0.0, 1.0),
            csp_rules: self.csp_rules,
            anti_alias: dual.anti_alias.unwrap_or(self.anti_alias),
            spacing: dual.spacing,
            stabilization: self.stabilization,
            stabilizer_mode: self.stabilizer_mode,
            pull_string_radius: self.pull_string_radius,
            sharp_corners: self.sharp_corners,
            post_correction: 0,
            smoothing: self.smoothing,
            use_pressure: self.use_pressure,
            use_tilt: self.use_tilt,
            tilt_scale: self.tilt_scale,
            pressure_curve_gamma: self.pressure_curve_gamma,
            pressure_curve: self.pressure_curve.clone(),
            pressure_smoothing: self.pressure_smoothing,
            pressure_input_min: self.pressure_input_min,
            pressure_input_max: self.pressure_input_max,
            ignore_global_pressure_curve: self.ignore_global_pressure_curve,
            is_eraser: false,
            is_transparent_ink: false,
            is_bg_eraser: false,
            enable_flick_taper: false,
            tip_key: dual.tip_key.clone(),
            sub_tip_keys: dual.sub_tip_keys.clone(),
            sub_tip_order: dual.sub_tip_order,
            is_color_tip: dual.is_color_tip,
            is_dual_tone_tip: dual.is_dual_tone_tip,
            thickness: dual.thickness.clamp(0.05, 20.0),
            thickness_vertical: dual.thickness_vertical,
            custom_tip_angle: dual.angle,
            custom_tip_angle_dynamics: dual.angle_dynamics,
            custom_tip_rotation_random_scale: dual.rotation_random_scale,
            flip_h: dual.flip_h,
            flip_v: dual.flip_v,
            blend_tips_mode: dual.blend_tips_mode,
            brush_combine_mode: CspBrushCombineMode::Normal,
            texture_density: if paper.texture_key.is_some() { paper.density } else { 0.0 },
            paper_texture_key: paper.texture_key,
            surface_texture_id: None,
            grain: 0.0,
            paper_texture_mode: paper.mode,
            grain_mapping_mode: paper.mapping_mode,
            paper_texture_scale: paper.scale,
            paper_texture_rotate: paper.rotate,
            paper_texture_brightness: paper.brightness,
            paper_texture_contrast: paper.contrast,
            paper_texture_invert: paper.invert,
            // The color-mixing pass reads the second brush per dab and has no per-stroke step.
            paper_texture_apply_each_plot: paper.apply_each_plot
                || self.is_color_mixing_stamp_brush(),
            emphasize_density: paper.emphasize_density,
            wet_edge: 0.0,
            size_sensor: dual.size_sensor.clone().or_else(|| self.size_sensor.clone()),
            opacity_sensor: dual.opacity_sensor.clone(),
            density_sensor: dual.density_sensor.clone(),
            thickness_sensor: dual.thickness_sensor.clone(),
            interval_sensor: dual.interval_sensor.clone(),
            angle_sensor: dual.angle_sensor.clone(),
            texture_density_sensor: paper.density_sensor,
            dynamics: dyn_cfg,
            spray: dual.spray.clone(),
            taper: self.taper.clone(),
            dual_brush: false,
            dual_brush_config: None,
            is_ribbon: dual.is_ribbon,
            ribbon_repeat_mode: dual.ribbon_repeat_mode,
            secondary_size_mode: Some((self.size.max(0.25), dual.link_size, has_own_size_sensor)),
            ..Default::default()
        })
    }

    /// Pressure-driven pointed tips for line-art stamp brushes whose size follows pressure: the
    /// touchdown pressure ramps in over distance and the pen-up release is reshaped into a point
    /// (see `StrokePipelineConfig::natural_pressure_tips`). Brushes with their own Starting /
    /// Ending taper or speed flick taper keep those instead; paint simulations are left alone.
    pub fn natural_pressure_tips(&self) -> bool {
        self.use_pressure
            && !self.csp_rules
            && self.min_size_factor <= 0.25
            && !self.enable_flick_taper
            && !self.taper.as_ref().is_some_and(|t| t.is_active())
            && !self.is_natural_paint_brush()
            && !self.is_color_mixing_stamp_brush()
            && !self.is_ribbon_brush()
    }

    /// True if finalizing the stroke requires re-rasterizing the full finalized spline
    /// (when CSP Post-Correction > 0, Ending Taper `useOut` is enabled, or the pen-up tip is
    /// reshaped by [`Self::natural_pressure_tips`]).
    #[inline]
    pub fn requires_finalize_reraster(&self) -> bool {
        self.natural_pressure_tips()
            || self.post_correction > 0
            || self
                .taper
                .as_ref()
                .map(|t| t.is_active() && t.use_out)
                .unwrap_or(false)
    }
}

#[cfg(test)]
mod impasto_light_adoption_tests {
    use super::*;
    use crate::document::ImpastoLayerLight;

    fn brush_with(depth: f32, gloss: f32, contrast: f32, elev: f32, relief: f32) -> NativeBrushConfig {
        NativeBrushConfig {
            impasto: Some(ImpastoSettings {
                enabled: true,
                depth,
                bristle_relief: relief,
                gloss,
                relief_contrast: contrast,
                light_azimuth: 225.0,
                light_elevation: elev,
            }),
            ..NativeBrushConfig::default()
        }
    }

    /// Regression: switching from a "filbert"-like brush to a "blender"-like brush must not re-light
    /// the paint already on the layer. The blender adopts the layer's light, so the value committed
    /// back to the layer is unchanged, while its own relief shaping (`bristle_relief`) is preserved.
    #[test]
    fn second_brush_adopts_layer_light_and_keeps_relief_shaping() {
        let filbert = brush_with(0.66, 0.56, 0.60, 34.0, 0.72);
        let layer_light = filbert.impasto_layer_light().unwrap();

        let mut blender = brush_with(0.45, 0.32, 0.48, 36.0, 0.68);
        assert_ne!(blender.impasto_layer_light().unwrap(), layer_light);

        assert!(blender.adopt_layer_impasto_light(&layer_light));
        assert_eq!(blender.impasto_layer_light().unwrap(), layer_light);
        let imp = blender.impasto.unwrap();
        assert!(imp.enabled);
        assert_eq!(imp.bristle_relief, 0.68, "relief shaping must stay the brush's own");
    }

    #[test]
    fn no_adoption_when_layer_light_is_off_or_brush_has_no_impasto() {
        let mut b = brush_with(0.45, 0.32, 0.48, 36.0, 0.68);
        let before = b.clone();
        let off = ImpastoLayerLight { enabled: false, ..ImpastoLayerLight::default() };
        let flat = ImpastoLayerLight { depth: 0.0, ..ImpastoLayerLight::default() };
        assert!(!b.adopt_layer_impasto_light(&off));
        assert!(!b.adopt_layer_impasto_light(&flat));
        assert_eq!(b.impasto, before.impasto);

        let mut none = NativeBrushConfig::default();
        none.impasto = None;
        assert!(!none.adopt_layer_impasto_light(&ImpastoLayerLight::default()));
        assert!(none.impasto.is_none());
    }
}

#[cfg(test)]
mod csp_rules_tests {
    use super::*;

    #[test]
    fn csp_brushes_keep_their_own_pressure_switches_and_spacing() {
        let ink = NativeBrushConfig {
            use_pressure: false,
            spacing: 0.01,
            ..Default::default()
        };
        let csp = NativeBrushConfig {
            csp_rules: true,
            ..ink.clone()
        };
        // The brush switch is the size's own switch in CSP, so opacity and density still react.
        assert!(ink.sensors_skip_pressure());
        assert!(!csp.sensors_skip_pressure());
        assert_eq!(ink.effective_spacing(), 0.02);
        assert_eq!(csp.effective_spacing(), 0.01);
    }
}

#[cfg(test)]
mod pigment_strength_tests {
    use super::*;

    fn brush(perceptual_mixing: bool, slider: Option<f32>, bristles: bool) -> NativeBrushConfig {
        NativeBrushConfig {
            perceptual_mixing,
            natural_paint: slider.map(|pigment_mixing_strength| NaturalPaintSettings {
                enabled: bristles,
                pigment_mixing_strength,
                ..NaturalPaintSettings::default()
            }),
            ..NativeBrushConfig::default()
        }
    }

    #[test]
    fn regular_blending_turns_pigment_off_for_every_brush() {
        assert_eq!(brush(false, None, false).effective_pigment_strength(), 0.0);
        assert_eq!(brush(false, Some(0.9), true).effective_pigment_strength(), 0.0);
    }

    #[test]
    fn the_strength_slider_works_without_bristles() {
        assert_eq!(brush(true, Some(0.4), true).effective_pigment_strength(), 0.4);
        assert_eq!(brush(true, Some(0.4), false).effective_pigment_strength(), 0.4);
        assert!(brush(true, None, false).effective_pigment_strength() > 0.5);
    }

    #[test]
    fn erasers_and_blend_modes_do_not_merge_as_pigment() {
        let mut b = brush(true, None, false);
        assert!(b.stroke_pigment_strength() > 0.5);
        b.brush_combine_mode = CspBrushCombineMode::Multiply;
        assert_eq!(b.stroke_pigment_strength(), 0.0);
        b.brush_combine_mode = CspBrushCombineMode::Normal;
        b.is_eraser = true;
        assert_eq!(b.stroke_pigment_strength(), 0.0);
    }
}
