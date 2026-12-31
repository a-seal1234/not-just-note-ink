//! Strongly-typed InkStudio document & layer hierarchy metadata matching `src/types/editor.ts`.
//!
//! Serializes directly to React's camelCase JSON shape (`LayerItem`, `CanvasDimensions`, etc.)
//! without ever sending full-resolution raster or mask buffers over IPC.

use crate::history::HistoryStateSnapshot;
use crate::tiles::TileFormat;
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::BTreeMap;

pub type DocumentId = String;
pub type LayerId = String;

/// Custom deserializer for `vector_strokes` that handles both v1 (array) and v2 (object) forms.
/// v1: `VectorStroke[]` → converts to `VectorLayerState` with auto-assigned `vec_num`s.
/// v2: `VectorLayerState` object → deserializes directly.
fn deserialize_vector_strokes<'de, D>(deserializer: D) -> Result<Option<crate::vector::VectorLayerState>, D::Error>
where
    D: Deserializer<'de>,
{
    use serde_json::Value;
    let value = Value::deserialize(deserializer)?;
    match value {
        Value::Array(arr) => {
            // v1 format: array of VectorStroke objects
            let mut state = crate::vector::VectorLayerState::new();
            let mut order = Vec::new();
            let mut strokes = BTreeMap::new();
            for (idx, stroke_val) in arr.into_iter().enumerate() {
                if let Ok(stroke) = serde_json::from_value::<crate::vector::VectorStroke>(stroke_val) {
                    let vec_num = state.allocate_vec_num();
                    let mut stroke = stroke;
                    stroke.vec_num = vec_num;
                    order.push(vec_num);
                    strokes.insert(vec_num, std::sync::Arc::new(stroke));
                }
            }
            // Rebuild the state with the migrated strokes
            let next_vec_num = state.next_vec_num;
            Ok(Some(crate::vector::VectorLayerState {
                next_vec_num,
                strokes,
                order,
                ..Default::default()
            }))
        }
        Value::Null => Ok(None),
        _ => {
            // v2 format: VectorLayerState object
            serde_json::from_value(value).map(Some).map_err(serde::de::Error::custom)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasDimensions {
    pub width: u32,
    pub height: u32,
    #[serde(default = "default_dpi")]
    pub dpi: u32,
}

fn default_dpi() -> u32 {
    300
}

impl Default for CanvasDimensions {
    fn default() -> Self {
        Self {
            width: 1920,
            height: 1080,
            dpi: 300,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CanvasColorMode {
    #[default]
    Color,
    Grayscale,
    Monochrome,
}

impl CanvasColorMode {
    pub fn from_str_lossy(s: &str) -> Self {
        match s.to_ascii_lowercase().as_str() {
            "grayscale" | "gray" => Self::Grayscale,
            "monochrome" | "mono" => Self::Monochrome,
            _ => Self::Color,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Color => "color",
            Self::Grayscale => "grayscale",
            Self::Monochrome => "monochrome",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ExpressionColor {
    #[default]
    Color,
    Gray,
    Monochrome,
}

impl ExpressionColor {
    pub fn from_str_lossy(s: &str) -> Self {
        match s.to_ascii_lowercase().as_str() {
            "gray" | "grayscale" => Self::Gray,
            "monochrome" | "mono" => Self::Monochrome,
            _ => Self::Color,
        }
    }

    pub fn to_tile_format(self) -> TileFormat {
        match self {
            Self::Monochrome => TileFormat::Monochrome1Bit,
            Self::Gray => TileFormat::Grayscale8Bit,
            Self::Color => TileFormat::Color32Bit,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LayerType {
    #[default]
    Raster,
    Folder,
    FrameFolder,
    Vector,
    Frame,
    Adjustment,
    Text,
    /// Stackable reference to a page of an ingested PDF source (TASK-214 Rev. 2 §2).
    /// Metadata-only: never allocates raster tiles (`has_tiles()` is false); the payload
    /// lives in [`PdfLinkedMeta`] and the PDF bytes in `.noteink` `sources/`.
    PdfLinked,
    /// D3.2: Playable media node (HTML widget / GIF / vector anim / 3D scene).
    /// Metadata-only: never allocates raster tiles (`has_tiles()` is false).
    Media,
}

impl LayerType {
    pub fn from_str_lossy(s: &str) -> Self {
        match s {
            "folder" => Self::Folder,
            "frame-folder" => Self::FrameFolder,
            "vector" => Self::Vector,
            "frame" => Self::Frame,
            "adjustment" => Self::Adjustment,
            "text" => Self::Text,
            "pdf-linked" => Self::PdfLinked,
            "media" => Self::Media,
            _ => Self::Raster,
        }
    }

    #[inline]
    pub fn is_folder_like(self) -> bool {
        matches!(self, Self::Folder | Self::FrameFolder)
    }

    /// Layer types that own raster tile storage. `PdfLinked` and `Media` are metadata-only
    /// and deliberately return `false` — no `SparseLayerGrid` tile allocation
    /// (TASK-214 Rev. 2 §2.1, D3.2).
    #[inline]
    pub fn has_tiles(self) -> bool {
        matches!(self, Self::Raster | Self::Vector | Self::Frame | Self::Text)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BlendMode {
    #[default]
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
    PassThrough,
    LinearBurn,
    AddGlow,
    ColorDodgeGlow,
    Divide,
    VividLight,
    LinearLight,
    PinLight,
    HardMix,
    Subtract,
    DarkerColor,
    LighterColor,
    Hue,
    Saturation,
    Color,
    Luminosity,
}

impl BlendMode {
    pub fn from_str_lossy(s: &str) -> Self {
        match s {
            "multiply" => Self::Multiply,
            "screen" => Self::Screen,
            "overlay" => Self::Overlay,
            "darken" => Self::Darken,
            "lighten" => Self::Lighten,
            "color-dodge" => Self::ColorDodge,
            "color-burn" => Self::ColorBurn,
            "hard-light" => Self::HardLight,
            "soft-light" => Self::SoftLight,
            "difference" => Self::Difference,
            "exclusion" => Self::Exclusion,
            "pass-through" => Self::PassThrough,
            "linear-burn" => Self::LinearBurn,
            "add-glow" => Self::AddGlow,
            "color-dodge-glow" => Self::ColorDodgeGlow,
            "divide" => Self::Divide,
            "vivid-light" => Self::VividLight,
            "linear-light" => Self::LinearLight,
            "pin-light" => Self::PinLight,
            "hard-mix" => Self::HardMix,
            "subtract" => Self::Subtract,
            "darker-color" => Self::DarkerColor,
            "lighter-color" => Self::LighterColor,
            "hue" => Self::Hue,
            "saturation" => Self::Saturation,
            "color" => Self::Color,
            "luminosity" => Self::Luminosity,
            _ => Self::Normal,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LayerColorLabel {
    #[default]
    None,
    Red,
    Orange,
    Yellow,
    Green,
    Cyan,
    Blue,
    Purple,
    Gray,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ToneDotShape {
    #[default]
    Circle,
    Euclidean,
    Line,
    /// CSP "Lozenge" (rhombus spot, perfect checkerboard at 50%). Kept as `diamond` for
    /// backwards compatibility with existing documents.
    Diamond,
    Square,
    Cross,
    Ellipse,
    /// CSP "Noise" (sand) tone; grain controlled by `tone_noise_size` / `tone_noise_factor`.
    Noise,
    SugarPlum,
    Asterisk,
    Star,
    Carrot,
    CherryRound,
    CherryMid,
    CherryThin,
    FlowerRound,
    FlowerMid,
    FlowerThin,
    CloverRound,
    CloverThin,
    NinjaStar,
    /// CSP "Diamond" (cut gemstone silhouette).
    Gem,
    Heart,
    Clubs,
    Spades,
    /// Texture tone: 1-bit threshold of a (paper / user) texture (`tone_texture_id`).
    Texture,
}

impl ToneDotShape {
    /// Legacy analytic spot functions evaluated in closed form by the shader.
    #[inline]
    pub fn analytic_code(self) -> Option<u32> {
        match self {
            Self::Circle => Some(0),
            Self::Euclidean => Some(1),
            Self::Line => Some(2),
            Self::Diamond => Some(3),
            Self::Square => Some(5),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ToneDensityType {
    Specified,
    #[default]
    Image,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Point2D {
    pub x: f64,
    pub y: f64,
}

/// Comic panel border / clipping polygon matching `ComicFrame` in `src/types/editor.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComicFrame {
    pub id: String,
    pub layer_id: String,
    pub polygon: Vec<Point2D>,
    pub border_width: f32,
    pub gutter_vertical: f32,
    pub gutter_horizontal: f32,
    pub clip_children: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_background: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stroke_color: Option<String>,
}

fn default_true() -> bool {
    true
}

fn default_opacity() -> f32 {
    1.0
}

/// Per-layer persistent impasto relief lighting settings (synced from active impasto brush or layer relight UI).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpastoLayerLight {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_impasto_depth")]
    pub depth: f32,
    #[serde(default = "default_impasto_gloss")]
    pub gloss: f32,
    #[serde(default = "default_impasto_contrast")]
    pub relief_contrast: f32,
    #[serde(default = "default_impasto_azimuth")]
    pub light_azimuth: f32,
    #[serde(default = "default_impasto_elevation")]
    pub light_elevation: f32,
}

fn default_impasto_depth() -> f32 {
    0.72
}
fn default_impasto_gloss() -> f32 {
    0.42
}
fn default_impasto_contrast() -> f32 {
    1.15
}
fn default_impasto_azimuth() -> f32 {
    315.0
}
fn default_impasto_elevation() -> f32 {
    50.0
}

impl Default for ImpastoLayerLight {
    fn default() -> Self {
        Self {
            enabled: true,
            depth: default_impasto_depth(),
            gloss: default_impasto_gloss(),
            relief_contrast: default_impasto_contrast(),
            light_azimuth: default_impasto_azimuth(),
            light_elevation: default_impasto_elevation(),
        }
    }
}

/// Metadata for a `LayerType::PdfLinked` layer (TASK-214 Rev. 2 §2.2): a stackable,
/// metadata-only reference to one page of an ingested PDF source. The PDF bytes live in
/// the `.noteink` archive under `sources/pdf/<sourceId>.pdf`; this struct never owns tiles.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfLinkedMeta {
    /// References `sources[].id` in the `.noteink` manifest.
    pub source_id: String,
    /// Which PDF page this layer shows.
    pub page_index: u32,
    /// `None` = full page; otherwise `[x, y, w, h]` in PDF points.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_rect: Option<[f32; 4]>,
    /// `[a, b, c, d, e, f]` affine matrix (scale/rotate/translate).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform: Option<[f32; 6]>,
    /// Layer opacity (0.0–1.0).
    #[serde(default = "default_opacity")]
    pub opacity: f32,
    #[serde(default)]
    pub blend_mode: BlendMode,
    /// `"transparent"` = overlay only; `None`/`"opaque"` = renders the PDF page as background.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render_bg: Option<String>,
}

/// Complete InkStudio layer metadata matching `LayerItem` in `src/types/editor.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerNodeMeta {
    pub id: LayerId,
    pub name: String,
    #[serde(rename = "type", default)]
    pub layer_type: LayerType,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default = "default_opacity")]
    pub opacity: f32,
    #[serde(default)]
    pub blend_mode: BlendMode,
    #[serde(default)]
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alpha_locked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clipped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collapsed: Option<bool>,
    #[serde(default)]
    pub parent_id: Option<LayerId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_reference: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_label: Option<LayerColorLabel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_color: Option<String>,

    // Screentone (CSP Tone Effect)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_tone_layer: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_frequency: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_angle: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_dot_shape: Option<ToneDotShape>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_density: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_density_type: Option<ToneDensityType>,
    /// Noise tone grain size in document pixels (`0.5..=32`, default `2`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_noise_size: Option<f32>,
    /// Noise tone clumping factor (`0..=100`, default `30`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_noise_factor: Option<f32>,
    /// CSP "Dot position" pattern offset in document pixels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_offset_x: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_offset_y: Option<f32>,
    /// Texture used by `Texture` tones and by texture-roughened dots
    /// (`paper:<id>` built-ins or `user:<hash>` imported textures).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_texture_id: Option<String>,
    /// Texture scale in percent (`10..=800`, default `100` = 1 texel per document pixel).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_texture_scale: Option<f32>,
    /// How strongly the texture roughens regular dots (`0..=100`, default `0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_texture_mix: Option<f32>,
    /// Swap which texture areas receive ink first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_texture_invert: Option<bool>,
    /// CSP "Reflect layer opacity": opacity changes dot size (true, default) or dot alpha (false).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_reflect_opacity: Option<bool>,
    /// CSP "Use color of image" (true): light paint is white between the dots and covers the layers
    /// below. "Use brightness of image" (false, default): only the dots are drawn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_white: Option<bool>,
    /// CSP "Posterization" of a tone from the image: `[density from which it applies, density it is
    /// drawn with]` in percent. Lighter parts than the lowest step get no dots. Empty is off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone_posterize: Option<Vec<[f32; 2]>>,

    // Layer Color Tint (CSP Layer Color)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_color_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer_sub_color: Option<String>,

    // Expression Color
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression_color: Option<ExpressionColor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mono_threshold: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mono_express_black: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mono_express_white: Option<bool>,

    // Non-destructive 8-bit Layer Mask metadata (mask pixels live exclusively in Rust `mask_tiles`)
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_mask: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask_version: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask_linked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask_thumbnail_url: Option<String>,

    // Rich non-destructive layer payloads (preserved losslessly for UI + `.ink` serialization)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adjustment_data: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub styles: Option<serde_json::Value>,
    #[serde(default, deserialize_with = "deserialize_vector_strokes", skip_serializing_if = "Option::is_none")]
    pub vector_strokes: Option<crate::vector::VectorLayerState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comic_frames: Option<Vec<ComicFrame>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_data: Option<serde_json::Value>,

    // PDF-linked layer payload (TASK-214 Rev. 2 §2.2): present only on `LayerType::PdfLinked`
    // layers; skipped entirely otherwise so existing `.ink` metadata stays clean.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf_linked: Option<PdfLinkedMeta>,

    // D3.2: Playable media node (HTML widget / GIF / vector anim / 3D scene).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_node: Option<super::media::PlayableMediaNode>,

    // Persistent 3D impasto relief lighting parameters (when layer has R16F impasto height tiles)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub impasto_light: Option<ImpastoLayerLight>,

    // Collaborative ownership metadata
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_peer_id: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_peer_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reserved_by_peer_id: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reserved_by_peer_name: Option<String>,
}

impl LayerNodeMeta {
    pub fn new_raster(id: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            layer_type: LayerType::Raster,
            visible: true,
            opacity: 1.0,
            blend_mode: BlendMode::Normal,
            locked: false,
            alpha_locked: Some(false),
            clipped: Some(false),
            collapsed: Some(false),
            parent_id: None,
            thumbnail_url: Some(String::new()),
            is_reference: None,
            color_label: None,
            background_color: None,
            is_tone_layer: None,
            tone_enabled: None,
            tone_frequency: None,
            tone_angle: None,
            tone_dot_shape: None,
            tone_density: None,
            tone_density_type: None,
            tone_noise_size: None,
            tone_noise_factor: None,
            tone_offset_x: None,
            tone_offset_y: None,
            tone_texture_id: None,
            tone_texture_scale: None,
            tone_texture_mix: None,
            tone_texture_invert: None,
            tone_reflect_opacity: None,
            tone_white: None,
            tone_posterize: None,
            layer_color_enabled: None,
            layer_color: None,
            layer_sub_color: None,
            expression_color: Some(ExpressionColor::Color),
            mono_threshold: Some(128),
            mono_express_black: Some(true),
            mono_express_white: Some(true),
            has_mask: false,
            mask_version: None,
            mask_enabled: None,
            mask_linked: None,
            mask_thumbnail_url: None,
            adjustment_data: None,
            styles: None,
            vector_strokes: None,
            comic_frames: None,
            text_data: None,
            pdf_linked: None,
            media_node: None,
            impasto_light: None,
            owner_peer_id: None,
            owner_peer_name: None,
            reserved_by_peer_id: None,
            reserved_by_peer_name: None,
        }
    }

    pub fn new_folder(id: impl Into<String>, name: impl Into<String>) -> Self {
        let mut meta = Self::new_raster(id, name);
        meta.layer_type = LayerType::Folder;
        meta.blend_mode = BlendMode::PassThrough;
        meta.expression_color = None;
        meta.mono_threshold = None;
        meta.mono_express_black = None;
        meta.mono_express_white = None;
        meta
    }
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

fn default_doc_tone_frequency() -> f32 {
    60.0
}

fn default_canvas_texture_strength() -> f32 {
    0.45
}

fn default_canvas_texture_scale() -> f32 {
    1.0
}

/// Document-level non-destructive canvas/paper surface texture overlay.
/// Rendered above the entire composited layer stack and intentionally hidden from the Layers panel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasTextureConfig {
    /// Built-in surface texture identifier (e.g., `"linen-canvas"`, `"cold-press-watercolor"`).
    pub texture_id: String,
    /// Overlay strength in `0.0..=1.0`.
    #[serde(default = "default_canvas_texture_strength")]
    pub strength: f32,
    /// Document-space pattern scale multiplier in `0.25..=4.0`.
    #[serde(default = "default_canvas_texture_scale")]
    pub scale: f32,
}

impl CanvasTextureConfig {
    /// Normalizes and validates texture configuration; returns `None` if disabled/empty.
    pub fn sanitized(mut self) -> Option<Self> {
        let trimmed = self.texture_id.trim().to_string();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
            return None;
        }
        self.texture_id = trimmed;
        self.strength = if self.strength.is_finite() {
            self.strength.clamp(0.0, 1.0)
        } else {
            default_canvas_texture_strength()
        };
        self.scale = if self.scale.is_finite() {
            self.scale.clamp(0.25, 4.0)
        } else {
            default_canvas_texture_scale()
        };
        Some(self)
    }
}

/// Partial property update sent from React layer panel / sliders to Rust.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerPropsPatch {
    pub name: Option<String>,
    pub visible: Option<bool>,
    pub opacity: Option<f32>,
    pub blend_mode: Option<BlendMode>,
    pub locked: Option<bool>,
    pub alpha_locked: Option<bool>,
    pub clipped: Option<bool>,
    pub collapsed: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub parent_id: Option<Option<LayerId>>,
    pub is_reference: Option<bool>,
    pub color_label: Option<LayerColorLabel>,
    pub is_tone_layer: Option<bool>,
    pub tone_enabled: Option<bool>,
    pub tone_frequency: Option<f32>,
    pub tone_angle: Option<f32>,
    pub tone_dot_shape: Option<ToneDotShape>,
    pub tone_density: Option<f32>,
    pub tone_density_type: Option<ToneDensityType>,
    pub tone_noise_size: Option<f32>,
    pub tone_noise_factor: Option<f32>,
    pub tone_offset_x: Option<f32>,
    pub tone_offset_y: Option<f32>,
    /// `Some("")` clears the texture.
    pub tone_texture_id: Option<String>,
    pub tone_texture_scale: Option<f32>,
    pub tone_texture_mix: Option<f32>,
    pub tone_texture_invert: Option<bool>,
    pub tone_reflect_opacity: Option<bool>,
    pub tone_white: Option<bool>,
    pub tone_posterize: Option<Vec<[f32; 2]>>,
    pub layer_color_enabled: Option<bool>,
    pub layer_color: Option<String>,
    pub layer_sub_color: Option<String>,
    pub expression_color: Option<ExpressionColor>,
    pub mono_threshold: Option<u8>,
    pub mono_express_black: Option<bool>,
    pub mono_express_white: Option<bool>,
    pub mask_enabled: Option<bool>,
    pub mask_linked: Option<bool>,
    pub adjustment_data: Option<serde_json::Value>,
    pub styles: Option<serde_json::Value>,
    pub comic_frames: Option<Vec<ComicFrame>>,
    pub text_data: Option<serde_json::Value>,
    pub vector_strokes: Option<crate::vector::VectorLayerState>,
    pub impasto_light: Option<ImpastoLayerLight>,
    /// Optional coalesce key for slider drags (`opacity:layer-1`, `tone-freq:layer-1`, etc.).
    pub coalesce_key: Option<String>,
    /// Optional custom history label.
    pub history_label: Option<String>,
    /// Set false to suppress recording a history step (e.g. UI-only folder collapse).
    pub record_history: Option<bool>,
}

/// Compact document snapshot returned from Rust to React (metadata + tiny thumbnails only!).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentMetaSnapshot {
    pub id: DocumentId,
    pub name: String,
    pub dimensions: CanvasDimensions,
    pub color_mode: CanvasColorMode,
    #[serde(default = "default_doc_tone_frequency")]
    pub default_tone_frequency: f32,
    pub layers: Vec<LayerNodeMeta>,
    pub active_layer_id: Option<LayerId>,
    pub history: HistoryStateSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_data_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perspective_ruler: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub straight_ruler: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub animation_timeline: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timelapse: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas_texture: Option<CanvasTextureConfig>,
    #[serde(default)]
    pub work_time_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_linked_layer_type_is_metadata_only() {
        // TASK-214 Rev. 2 §2.1: PdfLinked never allocates raster tiles.
        assert!(!LayerType::PdfLinked.has_tiles());
        assert!(LayerType::Raster.has_tiles());
        assert!(LayerType::Vector.has_tiles());
        assert!(!LayerType::Folder.has_tiles());
        assert_eq!(LayerType::from_str_lossy("pdf-linked"), LayerType::PdfLinked);
    }

    #[test]
    fn pdf_linked_meta_serde_rules() {
        // Absent on plain layers so existing `.ink` metadata stays clean.
        let plain = LayerNodeMeta::new_raster("l1", "Plain");
        let plain_json = serde_json::to_value(&plain).unwrap();
        assert!(plain_json.get("pdfLinked").is_none());

        let mut meta = LayerNodeMeta::new_raster("l2", "PDF Page");
        meta.layer_type = LayerType::PdfLinked;
        meta.pdf_linked = Some(PdfLinkedMeta {
            source_id: "src-1".to_string(),
            page_index: 3,
            crop_rect: None,
            transform: Some([1.0, 0.0, 0.0, 1.0, 12.0, 34.0]),
            opacity: 1.0,
            blend_mode: BlendMode::Normal,
            render_bg: None,
        });
        let json = serde_json::to_value(&meta).unwrap();
        assert_eq!(json["type"], "pdf-linked");
        assert_eq!(json["pdfLinked"]["sourceId"], "src-1");
        assert_eq!(json["pdfLinked"]["pageIndex"], 3);
        // None optionals are skipped, not nulled.
        assert!(json["pdfLinked"].get("cropRect").is_none());
        assert!(json["pdfLinked"].get("renderBg").is_none());
        assert_eq!(
            json["pdfLinked"]["transform"],
            serde_json::json!([1.0, 0.0, 0.0, 1.0, 12.0, 34.0])
        );

        // Round-trip through JSON.
        let back: LayerNodeMeta = serde_json::from_value(json).unwrap();
        assert_eq!(back.layer_type, LayerType::PdfLinked);
        assert_eq!(back.pdf_linked, meta.pdf_linked);

        // Legacy metadata without the field still deserializes (`.ink` backward-compat).
        let legacy: LayerNodeMeta = serde_json::from_value(plain_json).unwrap();
        assert_eq!(legacy.layer_type, LayerType::Raster);
        assert!(legacy.pdf_linked.is_none());
    }
}
