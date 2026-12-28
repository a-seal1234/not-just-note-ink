//! Strongly-typed engine commands, events, input samples, and rendering configs.
//! Completely decoupled from Tauri, wry, or WebView2.

use serde::{Deserialize, Serialize};
use std::ffi::c_void;
use std::sync::Arc;

/// Preferred DX12 GPU adapter class for native engine initialization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum GpuPowerPreference {
    /// Prefer discrete / high-performance GPU, falling back to integrated GPU and WARP.
    #[default]
    HighPerformance,
    /// Prefer integrated / low-power GPU, falling back to discrete GPU and WARP.
    LowPower,
    /// Follow OS default DXGI adapter order, falling back through all hardware adapters and WARP.
    Default,
}

/// GPU adapter & fallback preferences passed into `GpuRenderer::new_with_options` / `EngineConfig`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct GpuInitPreferences {
    pub power_preference: GpuPowerPreference,
    /// When true (Safe / Software Compatibility Mode), try Microsoft Basic Render Driver (WARP)
    /// first, falling back to hardware adapters only if WARP is unavailable.
    pub force_software_adapter: bool,
    /// Skip DX12 entirely and run the CPU compatibility renderer (`crate::cpu`): Preferences →
    /// Performance → software mode, or `INK_ENGINE_BACKEND=cpu`. Wins over `force_software_adapter`.
    pub force_cpu_renderer: bool,
}

impl GpuInitPreferences {
    /// Applies the `INK_ENGINE_BACKEND` override (`cpu`, `warp`/`lavapipe`/`llvmpipe`,
    /// `gpu`/`dx12`/`vulkan`/`hardware`).
    pub fn with_env_backend_override(mut self) -> Self {
        if let Ok(v) = std::env::var("INK_ENGINE_BACKEND") {
            match v.trim().to_ascii_lowercase().as_str() {
                "cpu" | "software" | "compat" => {
                    self.force_cpu_renderer = true;
                }
                // The OS software rasterizer: WARP on Windows, Mesa lavapipe (llvmpipe) on Linux.
                "warp" | "lavapipe" | "llvmpipe" => {
                    self.force_cpu_renderer = false;
                    self.force_software_adapter = true;
                }
                "gpu" | "dx12" | "vulkan" | "hardware" => {
                    self.force_cpu_renderer = false;
                    self.force_software_adapter = false;
                }
                _ => {}
            }
        }
        self
    }
}

/// Physical client-pixel bounds of the canvas viewport cutout inside the host window.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewportRect {
    /// Left offset in physical pixels relative to the host window's client origin.
    pub x_px: i32,
    /// Top offset in physical pixels relative to the host window's client origin.
    pub y_px: i32,
    /// Physical pixel width of the swapchain surface.
    pub width_px: u32,
    /// Physical pixel height of the swapchain surface.
    pub height_px: u32,
    /// Effective device pixel ratio (`physical_px / viewport_css_px`), including WebView zoom.
    pub dpr: f32,
}

impl Default for ViewportRect {
    fn default() -> Self {
        Self {
            x_px: 0,
            y_px: 0,
            width_px: 0,
            height_px: 0,
            dpr: 1.0,
        }
    }
}

impl ViewportRect {
    #[inline]
    pub fn safe_dpr(&self) -> f32 {
        if self.dpr.is_finite() && self.dpr > 0.05 {
            self.dpr
        } else {
            1.0
        }
    }

    #[inline]
    pub fn css_width(&self) -> f32 {
        self.width_px as f32 / self.safe_dpr()
    }

    #[inline]
    pub fn css_height(&self) -> f32 {
        self.height_px as f32 / self.safe_dpr()
    }

    #[inline]
    pub fn contains_phys(&self, phys_x: f32, phys_y: f32) -> bool {
        if self.width_px == 0 || self.height_px == 0 {
            return false;
        }
        let x0 = self.x_px as f32;
        let y0 = self.y_px as f32;
        let x1 = x0 + self.width_px as f32;
        let y1 = y0 + self.height_px as f32;
        phys_x >= x0 && phys_x < x1 && phys_y >= y0 && phys_y < y1
    }

    /// Converts window-client physical pixels to viewport-local CSS pixels.
    #[inline]
    pub fn phys_to_local_css(&self, phys_x: f32, phys_y: f32) -> (f32, f32) {
        let dpr = self.safe_dpr();
        (
            (phys_x - self.x_px as f32) / dpr,
            (phys_y - self.y_px as f32) / dpr,
        )
    }

    /// Converts window-client physical pixels to swapchain-local physical pixels.
    #[inline]
    pub fn phys_to_local_phys(&self, phys_x: f32, phys_y: f32) -> (f32, f32) {
        (phys_x - self.x_px as f32, phys_y - self.y_px as f32)
    }
}

/// An occluded UI rectangle in physical window client pixels (modals, popovers,
/// context menus, FloatingBrushPill, floating dock panels, etc.).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl UiRect {
    #[inline]
    pub fn contains(&self, px: f32, py: f32) -> bool {
        self.width > 0.0
            && self.height > 0.0
            && px >= self.x
            && px <= self.x + self.width
            && py >= self.y
            && py <= self.y + self.height
    }
}

/// 2D affine canvas camera transform matching `CameraTransformState` and
/// `formatArtboardTransform` in `src/components/canvasArea/types.ts` pixel-for-pixel.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraState {
    pub pan_x: f32,
    pub pan_y: f32,
    pub zoom: f32,
    pub rotation: f32,
    pub flip_x: bool,
    pub flip_y: bool,
}

impl Default for CameraState {
    fn default() -> Self {
        Self {
            pan_x: 0.0,
            pan_y: 0.0,
            zoom: 1.0,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        }
    }
}

/// World-Space layout of a multi-page notebook for Continuous-Scroll camera clamping.
///
/// All rects are in ACTIVE-document pixel space: `bounds` is the union of every laid-out
/// page's World rect (see `computeNotebookWorldLayout` in `src/utils/notebookLayout.ts`),
/// `active_rect` is the active page's own World rect. Mirrors `WorldBounds` +
/// `PageWorldRect` pixel-for-pixel so the engine clamp and the TS
/// `clampPanToWorldBounds` (`src/utils/notebookWorldCamera.ts`) agree exactly.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldLayoutBounds {
    /// Union of all page World rects `[x, y, width, height]`.
    pub bounds: [f32; 4],
    /// Active page World rect `[x, y, width, height]`.
    pub active_rect: [f32; 4],
}

/// Active tool classification used to determine whether native GPU brush capture fires.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NativeToolKind {
    #[default]
    Brush,
    Decoration,
    Eraser,
    SelectPen,
    SelectEraser,
    Liquify,
    Retouch,
    Other,
}

impl NativeToolKind {
    #[inline]
    pub fn is_native_stroke_tool(self) -> bool {
        matches!(
            self,
            Self::Brush | Self::Decoration | Self::Eraser | Self::SelectPen | Self::SelectEraser
        )
    }

    #[inline]
    pub fn is_selection_brush_tool(self) -> bool {
        matches!(self, Self::SelectPen | Self::SelectEraser)
    }
}

/// GPU brush cursor visual configuration.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorConfig {
    /// Active brush diameter in document pixels.
    pub size: f32,
    /// Brush tip thickness ratio (0.05..=1.0).
    pub thickness_ratio: f32,
    /// Whether thickness compresses vertically instead of horizontally.
    pub thickness_vertical: bool,
    /// Brush tip angle in degrees (canvas-space).
    pub tip_angle_deg: f32,
    /// Square brush outline instead of circular/elliptical.
    pub is_square: bool,
    /// Whether the native GPU brush cursor ring should be shown when hovering canvas.
    pub visible: bool,
    /// Draw the uploaded brush-tip silhouette (see [`CursorShape`]) instead of an ellipse.
    #[serde(default)]
    pub use_tip_shape: bool,
    /// Tip image aspect ratio (`height / width`) so the silhouette keeps its proportions.
    #[serde(default = "default_tip_aspect")]
    pub tip_aspect: f32,
    /// Which live input rotates the cursor silhouette (mirrors the stroke's angle dynamics).
    #[serde(default)]
    pub rotation_source: CursorRotationSource,
    /// Static silhouette orientation offset in degrees (e.g. +90° for bristle-ribbon tips).
    #[serde(default)]
    pub orientation_offset_deg: f32,
}

fn default_tip_aspect() -> f32 {
    1.0
}

/// Live input that drives dynamic brush cursor rotation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CursorRotationSource {
    #[default]
    None,
    Direction,
    Tilt,
    Twist,
}

impl Default for CursorConfig {
    fn default() -> Self {
        Self {
            size: 16.0,
            thickness_ratio: 1.0,
            thickness_vertical: false,
            tip_angle_deg: 0.0,
            is_square: false,
            visible: true,
            use_tip_shape: false,
            tip_aspect: 1.0,
            rotation_source: CursorRotationSource::None,
            orientation_offset_deg: 0.0,
        }
    }
}

/// Brush-tip silhouette for the native GPU cursor, encoded as a signed distance field.
///
/// `sdf` holds `width * height` row-major distances in texels (negative inside the tip),
/// quantized as `distance * 16`. The tip's own extent covers the centered fraction
/// `content_scale` of the field; the remainder is outside padding.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorShape {
    pub width: u32,
    pub height: u32,
    pub sdf: Vec<i16>,
    pub content_scale: [f32; 2],
}

/// Minimal Phase 1 PoC GPU dab brush parameters.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushParams {
    /// Base brush diameter in document pixels.
    pub size: f32,
    /// Brush opacity (0.01..=1.0).
    pub opacity: f32,
    /// Edge hardness (0.0..=1.0, where 1.0 is crisp and 0.0 is soft airbrush falloff).
    pub hardness: f32,
    /// Dab spacing fraction of diameter (0.03..=1.0).
    pub spacing: f32,
    /// Minimum size ratio under zero pressure (0.0..=1.0).
    pub min_size_ratio: f32,
    /// Whether pressure modulates brush diameter.
    pub use_pressure_size: bool,
    /// Whether pressure modulates dab opacity.
    pub use_pressure_opacity: bool,
    /// Primary sRGB color `[r, g, b, a]` in `0.0..=1.0`.
    pub color: [f32; 4],
    /// True for destination-out erasing, false for normal premultiplied painting.
    pub is_eraser: bool,
}

impl Default for BrushParams {
    fn default() -> Self {
        Self {
            size: 16.0,
            opacity: 1.0,
            hardness: 0.9,
            spacing: 0.10,
            min_size_ratio: 0.15,
            use_pressure_size: true,
            use_pressure_opacity: false,
            color: [0.08, 0.08, 0.10, 1.0],
            is_eraser: false,
        }
    }
}

/// Mouse wheel action configured by user preferences.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WheelNavMode {
    #[default]
    Zoom,
    Scroll,
    BrushSize,
}

/// Configurable modifier key / button action matching `ModifierAction` in `src/types/settings.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModifierAction {
    #[default]
    None,
    Pan,
    Rotate,
    ZoomDrag,
    Eyedropper,
    BrushSize,
    StraightLine,
    TempEraser,
    Undo,
    SwapColors,
    QuickPalette,
}

impl ModifierAction {
    #[inline]
    pub fn to_nav_gesture(self) -> Option<NativeNavGesture> {
        match self {
            Self::Pan => Some(NativeNavGesture::Pan),
            Self::Rotate => Some(NativeNavGesture::Rotate),
            Self::ZoomDrag => Some(NativeNavGesture::ZoomDrag),
            _ => None,
        }
    }

    #[inline]
    pub fn blocks_native_stroke(self) -> bool {
        matches!(
            self,
            Self::Pan
                | Self::Rotate
                | Self::ZoomDrag
                | Self::Eyedropper
                | Self::BrushSize
                | Self::Undo
                | Self::SwapColors
                | Self::QuickPalette
        )
    }
}

/// User-remappable modifier key & stylus barrel bindings mirrored from `AppSettings.modifierKeys`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ModifierKeyBindings {
    pub space: ModifierAction,
    pub shift: ModifierAction,
    pub ctrl: ModifierAction,
    pub alt: ModifierAction,
    pub ctrl_space: ModifierAction,
    pub shift_space: ModifierAction,
    pub alt_space: ModifierAction,
    pub ctrl_alt: ModifierAction,
    pub shift_alt: ModifierAction,
    pub right_click: ModifierAction,
    pub middle_click: ModifierAction,
    pub stylus_button1: ModifierAction,
    pub stylus_button2: ModifierAction,
}

impl Default for ModifierKeyBindings {
    fn default() -> Self {
        Self {
            space: ModifierAction::Pan,
            shift: ModifierAction::StraightLine,
            ctrl: ModifierAction::None,
            alt: ModifierAction::Eyedropper,
            ctrl_space: ModifierAction::ZoomDrag,
            shift_space: ModifierAction::Rotate,
            alt_space: ModifierAction::None,
            ctrl_alt: ModifierAction::BrushSize,
            shift_alt: ModifierAction::BrushSize,
            right_click: ModifierAction::Eyedropper,
            middle_click: ModifierAction::Pan,
            stylus_button1: ModifierAction::Eyedropper,
            stylus_button2: ModifierAction::Pan,
        }
    }
}

impl ModifierKeyBindings {
    /// Resolves the active modifier action for a keyboard chord `(space, ctrl, shift, alt)`.
    #[inline]
    pub fn resolve_keyboard_chord(
        &self,
        space: bool,
        ctrl: bool,
        shift: bool,
        alt: bool,
    ) -> ModifierAction {
        if space && ctrl && self.ctrl_space != ModifierAction::None {
            return self.ctrl_space;
        }
        if space && shift && self.shift_space != ModifierAction::None {
            return self.shift_space;
        }
        if space && alt && self.alt_space != ModifierAction::None {
            return self.alt_space;
        }
        if ctrl && alt && self.ctrl_alt != ModifierAction::None {
            return self.ctrl_alt;
        }
        if shift && alt && self.shift_alt != ModifierAction::None {
            return self.shift_alt;
        }
        if space && self.space != ModifierAction::None {
            return self.space;
        }
        if alt && self.alt != ModifierAction::None {
            return self.alt;
        }
        if ctrl && self.ctrl != ModifierAction::None {
            return self.ctrl;
        }
        if shift && self.shift != ModifierAction::None {
            return self.shift;
        }
        ModifierAction::None
    }

    /// Returns whether 15-degree rotation snapping should be active for `(space, ctrl, alt)`.
    /// Alt/Ctrl snap rotation to 15° unless that modifier is itself bound to activate Rotate
    /// (e.g. `alt_space = Rotate` or `ctrl_space = Rotate`).
    #[inline]
    pub fn should_snap_rotation_15_deg(&self, space: bool, ctrl: bool, alt: bool) -> bool {
        let alt_activates_rotate = (space && self.alt_space == ModifierAction::Rotate)
            || self.alt == ModifierAction::Rotate;
        let ctrl_activates_rotate = (space && self.ctrl_space == ModifierAction::Rotate)
            || self.ctrl == ModifierAction::Rotate;
        (alt && !alt_activates_rotate) || (ctrl && !ctrl_activates_rotate)
    }
}

/// Serializable pro GPU brush-cursor visual options matching `gpu::CursorProOptions`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CursorProConfig {
    pub show_center_dot: bool,
    pub show_crosshair: bool,
    pub show_direction_tick: Option<bool>,
    pub center_dot_min_radius_css: f32,
}

impl Default for CursorProConfig {
    fn default() -> Self {
        let d = crate::gpu::CursorProOptions::default();
        Self {
            show_center_dot: d.show_center_dot,
            show_crosshair: d.show_crosshair,
            show_direction_tick: d.show_direction_tick,
            center_dot_min_radius_css: d.center_dot_min_radius_css,
        }
    }
}

impl From<CursorProConfig> for crate::gpu::CursorProOptions {
    fn from(c: CursorProConfig) -> Self {
        Self {
            show_center_dot: c.show_center_dot,
            show_crosshair: c.show_crosshair,
            show_direction_tick: c.show_direction_tick,
            center_dot_min_radius_css: c.center_dot_min_radius_css,
        }
    }
}

/// Native modifier & tool gating flags mirrored from UI/OS state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractionPolicy {
    pub active_tool: NativeToolKind,
    pub native_stroke_enabled: bool,
    pub wheel_mode: WheelNavMode,
    pub text_input_focused: bool,
    pub workspace_interacting: bool,
    pub modal_open: bool,
    #[serde(default)]
    pub modifier_keys: ModifierKeyBindings,
}

impl Default for InteractionPolicy {
    fn default() -> Self {
        Self {
            active_tool: NativeToolKind::Brush,
            native_stroke_enabled: true,
            wheel_mode: WheelNavMode::Zoom,
            text_input_focused: false,
            workspace_interacting: false,
            modal_open: false,
            modifier_keys: ModifierKeyBindings::default(),
        }
    }
}

/// High-frequency tablet/pen sample pushed directly into the lock-free `rtrb` ring buffer
/// from `src-tauri/src/tablet_input.rs` (zero JSON, zero IPC).
#[derive(Debug, Clone, Copy)]
pub struct NativeInputSample {
    /// Sub-pixel physical X coordinate relative to the top-level window client origin.
    pub phys_x: f32,
    /// Sub-pixel physical Y coordinate relative to the top-level window client origin.
    pub phys_y: f32,
    /// Normalized pen pressure in `0.0..=1.0`.
    pub pressure: f32,
    /// Pen tilt X in degrees (`-90..=90`).
    pub tilt_x: f32,
    /// Pen tilt Y in degrees (`-90..=90`).
    pub tilt_y: f32,
    /// Barrel twist in degrees (`0..=360`).
    pub twist: f32,
    /// QPC monotonic timestamp in milliseconds (same domain as `clock::now_ms()`).
    pub timestamp_ms: f64,
    /// Button bitmask: bit 0=tip, 1=barrel1, 2=barrel2, 3=eraser/inverted.
    pub buttons: u16,
    /// Phase: 0=hover, 1=down, 2=move/drag, 3=up, 4=leave.
    pub phase: u8,
    /// Backend: 1=wintab, 2=windows-ink, 3=mouse, 4=touch.
    pub backend: u8,
}

/// Active native camera navigation gesture kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeNavGesture {
    Pan,
    Rotate,
    ZoomDrag,
}

/// High-frequency native mouse/wheel navigation and hover events pushed into a lock-free
/// SPSC ring buffer directly from the Win32 subclass proc.
#[derive(Debug, Clone, Copy)]
pub enum NativeNavEvent {
    Hover {
        phys_x: f32,
        phys_y: f32,
        timestamp_ms: f64,
    },
    HoverLeave,
    GestureStart {
        gesture: NativeNavGesture,
        phys_x: f32,
        phys_y: f32,
        timestamp_ms: f64,
    },
    GestureMove {
        phys_x: f32,
        phys_y: f32,
        snap_15_deg: bool,
        timestamp_ms: f64,
    },
    GestureEnd {
        timestamp_ms: f64,
    },
    Wheel {
        phys_x: f32,
        phys_y: f32,
        delta_x: f32,
        delta_y: f32,
        ctrl_held: bool,
        shift_held: bool,
        timestamp_ms: f64,
    },
    MouseDraw {
        phys_x: f32,
        phys_y: f32,
        phase: u8, // 1=down, 2=move, 3=up
        shift_held: bool,
        alt_held: bool,
        timestamp_ms: f64,
    },
}

/// Recorded stylus sample point for Brush Studio live scratchpad replay.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScratchpadStrokePoint {
    pub x: f32,
    pub y: f32,
    pub pressure: f32,
    #[serde(default)]
    pub tilt_x: f32,
    #[serde(default)]
    pub tilt_y: f32,
    #[serde(default)]
    pub twist: f32,
    #[serde(default)]
    pub timestamp_ms: f64,
}

/// Recorded Brush Studio scratchpad stroke re-rendered live when brush parameters change.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScratchpadStrokeInput {
    pub points: Vec<ScratchpadStrokePoint>,
    pub color: [f32; 3],
    #[serde(default)]
    pub seed: u64,
}

/// Reply channel for offscreen GPU RGBA8 image renders (`(width, height, rgba8)`).
pub type Rgba8ImageReply = crossbeam_channel::Sender<Result<(u32, u32, Vec<u8>), String>>;

/// Reply channel for [`EngineCommand::CaptureViewportFrame`]: `(width, height, bgra8)`, rows
/// tightly packed (`width * 4` bytes), opaque.
#[cfg(target_os = "linux")]
pub type ViewportFrameReply = crossbeam_channel::Sender<Result<(u32, u32, Vec<u8>), String>>;

/// Typed control commands sent from the host UI/window layer into `ink-engine`.
///
/// No `Debug` derive: `AttachSurface` embeds a `SurfaceTarget` (raw handles, no `Debug`).
#[derive(Clone)]
pub enum EngineCommand {
    /// Updates the physical pixel cutout rect and effective DPI of the canvas viewport.
    SetViewport(ViewportRect),
    /// Replaces the list of occluded UI rects in physical client pixels.
    SetOccludedRects(Vec<UiRect>),
    /// Updates document pixel dimensions and allocates/clears the GPU canvas surface if changed.
    SetDocumentSize {
        width: u32,
        height: u32,
        show_checkerboard: bool,
    },
    /// Sets whether the artboard checkerboard transparency grid is shown (vs solid white paper).
    SetShowCheckerboard(bool),
    /// Sets the canvas matte background sRGB color `[r, g, b, a]` synced from the active UI theme.
    SetMatteColor([f32; 4]),
    /// Updates the camera transform from programmatic UI actions (Navigator, buttons, resize, reset).
    SetCamera(CameraState),
    /// Continuous Scroll: replaces the World-Space layout the camera clamp uses so panning
    /// can travel across the full multi-page notebook (`None` = legacy single-artboard clamp).
    SetWorldLayout(Option<crate::types::WorldLayoutBounds>),
    /// Updates the native GPU brush cursor configuration.
    SetCursorConfig(CursorConfig),
    /// Uploads (or clears with `None`) the brush-tip silhouette drawn by the GPU cursor.
    SetCursorShape(Option<Box<CursorShape>>),
    /// Updates the Phase 1 PoC GPU dab brush parameters.
    SetBrushParams(BrushParams),
    /// Updates the full Phase 4/5 CSP-compatible native GPU brush configuration (only sent on change).
    SetFullBrushConfig(Box<crate::brush::NativeBrushConfig>),
    /// Cleans the persistent dirty GPU brush pigment reservoir (`None` = clean all presets).
    CleanDirtyBrush(Option<String>),
    /// Toggles whether native brush strokes paint onto the active layer's 8-bit mask plane.
    SetMaskMode(bool),
    /// Renders an authentic GPU S-curve brush preview card on the DX12 render thread.
    RenderBrushPreview {
        brush: Box<crate::brush::NativeBrushConfig>,
        width: u32,
        height: u32,
        reply: Rgba8ImageReply,
    },
    /// Renders Brush Studio live scratchpad strokes on DX12 with the live-edited brush config.
    RenderScratchpadPreview {
        brush: Box<crate::brush::NativeBrushConfig>,
        strokes: Vec<ScratchpadStrokeInput>,
        width: u32,
        height: u32,
        reply: Rgba8ImageReply,
    },
    /// Updates global stylus pressure curve (`AppSettings.pressureCurve`).
    SetGlobalPressureCurve(crate::stroke::GlobalPressureCurve),
    /// Updates active straight ruler & perspective ruler snapping configurations.
    SetRulers {
        straight: Option<crate::stroke::StraightRulerConfig>,
        perspective: Option<crate::stroke::PerspectiveRulerConfig>,
    },
    /// Updates active symmetry / mirror / radial / kaleidoscope ruler configuration.
    SetSymmetryRuler(Option<crate::stroke::SymmetryRulerConfig>),
    /// Updates stabilizer physics mode (`WeightedEma` vs `PullString` "Lazy Mouse") & radius.
    SetStabilizerMode {
        mode: crate::stroke::StabilizerMode,
        pull_string_radius_px: f32,
    },
    /// Updates optional pro GPU brush-cursor visual features (center dot, crosshair, direction tick).
    SetCursorProOptions(crate::gpu::CursorProOptions),
    /// Synchronous engine-thread barrier: flushes (or cancels) any active native GPU stroke
    /// before document/history mutations (`undo`, `redo`, `delete_layer`, `merge_down`, etc.).
    BarrierFlushOrCancelStroke {
        commit: bool,
        reply: crossbeam_channel::Sender<()>,
    },
    /// Content-hashed one-time binary upload for `.sut` / `.inkb` / custom brush tips & paper textures.
    UploadBrushTexture {
        hash: String,
        kind: crate::brush::BrushTextureKind,
        is_png: bool,
        width: u32,
        height: u32,
        data: Vec<u8>,
    },
    /// Updates tool & interaction policy flags.
    SetInteractionPolicy(InteractionPolicy),
    /// Shows or hides rendering (e.g. hidden on Welcome Home screen or minimized window).
    SetVisible(bool),
    /// Clears the active layer or GPU canvas texture to transparent.
    ClearCanvas,
    /// Updates full viewport display configuration (soft-proof, value check, onion skins,
    /// animation cel visibility overrides, layer stack caching, matte color, checkerboard).
    SetDisplayConfig(crate::compositor::CompositorDisplayConfig),
    /// Explicitly invalidates the 3-slice baked layer stack cache & styled-layer cache.
    InvalidateCompositorCache,
    /// Evicts all GPU tile pool, compositor, and selection resources owned by a closed document
    /// and shrinks idle/empty GPU atlases back to their compact initial footprint.
    InvalidateDocument(String),
    /// Executes a headless GPU document flatten (`render_document_flattened`) on the DX12
    /// render thread using the already-warm `GpuTilePool`, returning `(w, h, rgba8)` via `reply`.
    RenderDocumentFlattened {
        doc_id: Option<String>,
        options: crate::compositor::FlattenOptions,
        reply: Rgba8ImageReply,
    },
    /// Flattens a document that is not open in the document manager (e.g. a comic page during a
    /// batch export) and frees its GPU resources again. Needs the GPU renderer: the CPU one
    /// leaves out comic frames and adjustment layers.
    RenderSnapshotFlattened {
        doc: std::sync::Arc<crate::document::Document>,
        options: crate::compositor::FlattenOptions,
        reply: Rgba8ImageReply,
    },
    /// Executes a GPU-accurate single-layer thumbnail render on the DX12 render thread.
    RenderLayerThumbnail {
        doc_id: Option<String>,
        layer_id: String,
        max_dim: u32,
        reply: Rgba8ImageReply,
    },
    /// Synchronizes the active Rust `Document` (dirty tiles, GPU mipmaps, and composited texture)
    /// into the DX12 `GpuRenderer`.
    SyncActiveDocument,
    /// Updates the L1 GPU VRAM tile atlas budget in bytes.
    SetVramBudget(u64),
    /// Flushes all resident tiles from the L1 GPU VRAM tile atlas pool.
    FlushGpuPool,
    /// Notifies the engine that the host window was resized, DPI changed, or restored.
    NotifySurfaceInvalidated,
    /// Requests a lightweight non-reconfiguring repaint of the current swapchain (e.g. on
    /// window reactivation) without calling `ResizeBuffers`.
    RequestRepaint,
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
        target: SurfaceTarget,
        done: crossbeam_channel::Sender<Result<(), String>>,
    },
    /// Commits any active native stroke, ends any active camera navigation gesture, clears
    /// stale stashed input events, and hides the live brush cursor (e.g. on host window
    /// deactivation / focus loss so returning to the app never resumes a wedged pen/nav state).
    ResetActiveInteractions,
    // --- Phase 6: GPU Liquify, 5-Mode Transform/Warp, Live Tool/Filter Previews & Collab Drafts ---
    LiquifyBegin {
        multi_layer: bool,
        layer_ids: Option<Vec<String>>,
        reply: crossbeam_channel::Sender<Result<Vec<String>, String>>,
    },
    LiquifyStep {
        step: crate::tools::LiquifyStepParams,
        reply: crossbeam_channel::Sender<Result<crate::tiles::RectI32, String>>,
    },
    LiquifyCommit {
        reply: crossbeam_channel::Sender<Result<(Vec<String>, crate::tiles::RectI32), String>>,
    },
    LiquifyCancel,
    TransformBegin {
        mode: crate::tools::TransformMode,
        layer_ids: Option<Vec<String>>,
        ignore_selection: bool,
        reply: crossbeam_channel::Sender<Result<crate::tools::TransformSessionSnapshot, String>>,
    },
    TransformUpdate {
        payload: crate::tools::TransformUpdatePayload,
        reply: crossbeam_channel::Sender<Result<crate::tools::TransformSessionSnapshot, String>>,
    },
    TransformSwitchMode {
        next_mode: crate::tools::TransformMode,
        reply: crossbeam_channel::Sender<Result<crate::tools::TransformSessionSnapshot, String>>,
    },
    TransformCommit {
        reply: crossbeam_channel::Sender<Result<crate::tools::TransformCommitResult, String>>,
    },
    TransformCancel,
    SetToolPreviewRgba8 {
        rect: crate::tiles::RectI32,
        rgba: Vec<u8>,
        opacity: f32,
        replaced_layer_id: Option<String>,
    },
    ClearToolPreview,
    RemoteStrokeStart(crate::collab::RemoteStrokeStartParams),
    RemoteStrokeChunk {
        peer_id: String,
        stroke_id: String,
        points: Vec<crate::collab::RemoteStrokePoint>,
    },
    /// The peer lifted the pen: the draft stays until its tiles land (or a 10 s timeout).
    RemoteStrokeFinish {
        peer_id: String,
        stroke_id: String,
    },
    RemoteStrokeDispose {
        peer_id: String,
        stroke_id: String,
    },
    RemotePeerDispose {
        peer_id: String,
    },
    /// Handoff: the committed tiles of these `(peer_id, stroke_id)` strokes were applied to the
    /// document; drop their drafts and re-sync the document in the same engine step, so the
    /// next frame shows the final tiles without the draft (no double-draw, no gap).
    RemoteStrokesHandoff {
        strokes: Vec<(String, String)>,
    },
    /// Drops all drafts on a layer (layer deleted / cleared by a peer).
    RemoteLayerDispose {
        layer_id: String,
    },
    /// Drops every remote draft (document replaced, disconnected).
    RemoteDraftsClear,
    /// Toggles whether `EngineEvent::StrokeCommitted` includes the full `points` array
    /// (enabled only when multiplayer collaboration is connected, avoiding per-stroke cloning &
    /// JSON serialization overhead during solo sketching).
    SetCollabPointsEnabled(bool),
    /// Linux: copies the canvas viewport frame as shown on screen (camera, matte, overlays,
    /// cursor) into RAM, for the time-lapse "app window" capture. The GPU renderer reads back
    /// the next frame it renders (and schedules one); the CPU renderer copies its last frame.
    #[cfg(target_os = "linux")]
    CaptureViewportFrame { reply: ViewportFrameReply },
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
    ClearVectorMesh {
        doc_id: String,
        layer_id: String,
    },
    /// Phase 2 Hard Cutover: Rebuilds a Vector Layer's GPU mesh directly from Rust
    /// `VectorLayerState` (+ optional active `in_flight_vector_stroke`) and marks dirty.
    RebuildVectorMesh {
        doc_id: String,
        layer_id: String,
    },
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
    /// Requests a graceful shutdown of the engine thread.
    Shutdown,
}

/// Live GPU and latency telemetry emitted periodically to the host UI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineDiagnostics {
    pub ready: bool,
    pub adapter_name: String,
    pub backend: String,
    pub present_mode: String,
    pub fps: f32,
    pub frame_time_ms: f32,
    pub input_to_present_ms: f32,
    pub swapchain_width: u32,
    pub swapchain_height: u32,
    pub doc_width: u32,
    pub doc_height: u32,
    pub active_stroke_dabs: u64,
    pub total_frames_rendered: u64,
    pub device_lost_recoveries: u32,
    pub max_frame_latency: u32,
    pub composition_mode: String,
    #[serde(default)]
    pub gpu_vram_used_bytes: u64,
    #[serde(default)]
    pub gpu_vram_budget_bytes: u64,
    #[serde(default)]
    pub gpu_tiles_resident: u32,
    #[serde(default)]
    pub gpu_tiles_capacity: u32,
    #[serde(default)]
    pub stack_cache_hits: u64,
    #[serde(default)]
    pub stack_cache_rebuilds: u64,
    #[serde(default)]
    pub is_idle: bool,
    #[serde(default)]
    pub color_atlas_grows: u64,
    #[serde(default)]
    pub color_atlas_evictions: u64,
    #[serde(default)]
    pub validation_error_count: u64,
    #[serde(default)]
    pub total_allocated_vram_bytes: u64,
    #[serde(default)]
    pub sync_readback_ms: f32,
    #[serde(default)]
    pub dropped_events: u64,
    /// B: samples drained by EngineCore (for WASM debugging)
    #[serde(default)]
    pub samples_drained: u64,
    /// D: compute shader dispatches (for WASM debugging)
    #[serde(default)]
    pub compute_dispatches: u64,
    /// Why the most recent device-lost recovery happened (wgpu error, D3D12 removed reason,
    /// or a caught render-loop panic). Empty until the first recovery.
    #[serde(default)]
    pub last_device_lost_reason: String,
}

impl Default for EngineDiagnostics {
    fn default() -> Self {
        Self {
            ready: false,
            adapter_name: "Initializing...".to_string(),
            backend: "DX12".to_string(),
            present_mode: "Fifo".to_string(),
            fps: 0.0,
            frame_time_ms: 0.0,
            input_to_present_ms: 0.0,
            swapchain_width: 0,
            swapchain_height: 0,
            doc_width: 1920,
            doc_height: 1080,
            active_stroke_dabs: 0,
            total_frames_rendered: 0,
            device_lost_recoveries: 0,
            max_frame_latency: 1,
            composition_mode: "DirectComposition".to_string(),
            gpu_vram_used_bytes: 0,
            gpu_vram_budget_bytes: 0,
            gpu_tiles_resident: 0,
            gpu_tiles_capacity: 0,
            stack_cache_hits: 0,
            stack_cache_rebuilds: 0,
            is_idle: true,
            color_atlas_grows: 0,
            color_atlas_evictions: 0,
            validation_error_count: 0,
            total_allocated_vram_bytes: 0,
            sync_readback_ms: 0.0,
            dropped_events: 0,
            samples_drained: 0,
            compute_dispatches: 0,
            last_device_lost_reason: String::new(),
        }
    }
}

/// Compact 64x64 PNG data URL update for a single layer and/or its non-destructive mask.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailUpdate {
    pub layer_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mask_thumbnail_url: Option<String>,
}

/// Lightweight events emitted from `ink-engine` back to the host (throttled outside hot strokes).
#[derive(Debug, Clone)]
pub enum EngineEvent {
    /// Emitted when native Rust pan/zoom/rotate updates the camera.
    /// `commit` is true when a drag/wheel gesture completes so React can commit UI state.
    CameraChanged {
        camera: CameraState,
        commit: bool,
    },
    /// Periodic (~4 Hz) GPU & latency diagnostics snapshot.
    Diagnostics(EngineDiagnostics),
    /// Throttled (~60 Hz) pointer coordinate & pressure telemetry for StatusBar and the
    /// collaborative remote cursor (`None` coordinates = pointer left / stylus out of range).
    PointerStat {
        doc_x: Option<i32>,
        doc_y: Option<i32>,
        pressure: f32,
    },
    /// Emitted whenever Rust-side undo/redo history mutates (e.g. native stroke commit).
    HistoryChanged {
        doc_id: String,
        history: crate::history::HistoryStateSnapshot,
    },
    /// Emitted asynchronously when 64x64 layer/mask thumbnails finish rendering.
    ThumbnailsUpdated {
        doc_id: String,
        updates: Vec<ThumbnailUpdate>,
    },
    /// Emitted when a native DX12 brush stroke commits its CoW tile deltas to the active layer.
    StrokeCommitted {
        doc_id: String,
        layer_id: String,
        entry_id: String,
        dirty_rect: crate::tiles::RectI32,
        history: crate::history::HistoryStateSnapshot,
        points: Vec<crate::stroke::CommittedStrokePoint>,
        /// Real history stroke id (`stroke-<seed>`), identical to `HistoryEntry::stroke_id`, so
        /// peers' selective undo can address the stroke.
        stroke_id: String,
        /// The stroke painted the layer mask (peers need the mask, not raster tiles).
        is_mask: bool,
        /// Exact unique raster tile coords the stroke changed, including tiles that became
        /// empty (must go out as `TILE_CODEC_EMPTY`). Never the dirty-rect AABB.
        touched_coords: Vec<crate::tiles::TileCoord>,
        /// Id of the CoW tile capture taken inside the commit (see
        /// `collab::store_tile_captures`), when a collaboration session is active.
        collab_capture_id: Option<u64>,
    },
    /// Collaboration (author side): a raster brush stroke started; peers render it live.
    /// `stroke_id` is the `stroke-<seed>` id the later `StrokeCommitted` carries.
    CollabLiveStrokeStart {
        doc_id: String,
        layer_id: String,
        stroke_id: String,
        first_point: crate::stroke::CommittedStrokePoint,
        symmetry_ruler: Option<crate::stroke::SymmetryRulerConfig>,
    },
    /// Collaboration: stabilized / ruler-snapped points of the live stroke since the last chunk.
    CollabLiveStrokeChunk {
        doc_id: String,
        layer_id: String,
        stroke_id: String,
        points: Vec<crate::stroke::CommittedStrokePoint>,
    },
    /// Collaboration: the live stroke was abandoned without a commit (abort, layer switch,
    /// focus loss, Escape); peers drop its preview.
    CollabLiveStrokeCancel {
        doc_id: String,
        layer_id: String,
        stroke_id: String,
    },
    /// Emitted whenever a native selection mask changes (e.g. Select Pen / Select Eraser commit).
    SelectionChanged {
        doc_id: String,
        selection: crate::selection::SelectionMetaSnapshot,
    },
    /// Emitted when starting a native stroke on an empty animation frame automatically
    /// creates a new cel layer so the frontend timeline & layer list stay in sync.
    AutoCreatedCel {
        doc_id: String,
        frame_index: u32,
        layer: crate::document::LayerNodeMeta,
        folder: Option<crate::document::CelFolder>,
    },
    /// Emitted after OS DPI/display changes or window restore from minimize so the host UI
    /// re-measures physical viewport cutout bounds and occlusion rects even if CSS size is unchanged.
    ViewportInvalidated,
    /// Emitted immediately after DX12 device-lost recovery finishes recreating the GPU device,
    /// re-uploading cached custom brush tips & paper textures, and scheduling document sync.
    DeviceRecovered,
    /// Emitted when bounded LRU eviction drops custom uploaded brush tip / paper texture hashes
    /// from Rust caches so the JS bridge removes them from `uploadedBrushTextureHashes` and
    /// transparently re-uploads them if selected again later.
    BrushTexturesEvicted(Vec<String>),
    /// Emitted once when the render thread panicked and stopped. The engine accepts no more
    /// commands after this; the host must stop routing input to it.
    EngineCrashed { message: String },
}

/// Outcome of the host's composition commit callback (`on_configured`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompositionCommitStatus {
    /// The commit reached a live composition tree.
    Committed,
    /// The commit did not take effect (transient failure, or a loss report that is still
    /// throttled); the engine must commit again soon even if no new frame is presented.
    Retry,
    /// The host's composition device is lost: run device-lost recovery.
    Lost,
}

/// WASM: a leaked `HtmlCanvasElement` wrapper that is `Send + Sync` on a single-threaded
/// WASM runtime. Replaces the raw `canvas_ptr: usize` + transmute approach to prevent
/// Use-After-Free across `.await` points and clear provenance warnings.
#[cfg(target_arch = "wasm32")]
pub struct WasmCanvas(pub web_sys::HtmlCanvasElement);

#[cfg(target_arch = "wasm32")]
unsafe impl Send for WasmCanvas {}

#[cfg(target_arch = "wasm32")]
unsafe impl Sync for WasmCanvas {}

#[cfg(target_arch = "wasm32")]
impl Clone for WasmCanvas {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

/// Raw GPU surface target accepted by `ink-engine` without depending on Tauri/wry/WinUI.
#[derive(Clone)]
pub enum SurfaceTarget {
    /// Windows DirectComposition `IDCompositionVisual` raw COM pointer (`*mut c_void`).
    ///
    /// # Safety Contract
    /// - `visual_ptr` must be a valid, AddRef'd or host-kept `IDCompositionVisual` pointer
    ///   that outlives the engine thread (i.e. remains valid until `EngineHandle::shutdown()` joins).
    /// - `on_configured` is invoked immediately after `surface.configure(...)` so the host
    ///   commits `IDCompositionDevice::Commit()` after `wgpu-hal` calls `visual.SetContent(swapchain)`.
    ///   It returns `Lost` when the host's composition device is lost (e.g. DWM reset); the
    ///   engine then runs its device-lost recovery, which calls `on_recover_visual`. `Retry`
    ///   makes the engine re-commit on its next loop iteration.
    /// - Optional `on_recover_visual` is invoked during DX12 device-lost recovery AFTER the old
    ///   `wgpu::Surface` & swapchain have been dropped, allowing the host to check
    ///   `IDCompositionDevice::CheckDeviceState()`, recreate the DirectComposition tree if DWM
    ///   was reset, and return the fresh `IDCompositionVisual` pointer.
    CompositionVisual {
        visual_ptr: usize,
        on_configured: Arc<dyn Fn() -> CompositionCommitStatus + Send + Sync>,
        on_recover_visual: Option<Arc<dyn Fn() -> Option<usize> + Send + Sync>>,
    },
    /// Headless offscreen target for automated GPU/unit tests without a window.
    Headless { width: u32, height: u32 },
    /// Linux Wayland: the host's own canvas `wl_surface` (a subsurface placed below the
    /// WebKitGTK window). The GPU renderer creates its Vulkan swapchain on it; the CPU renderer
    /// attaches `wl_shm` buffers to it.
    ///
    /// # Safety Contract
    /// - `handles.wl_display` / `handles.wl_surface` must stay valid until
    ///   `EngineHandle::shutdown()` has joined the render thread.
    /// - The engine never dispatches the display's default event queue (the GTK main loop owns
    ///   it); it only reads its own `wl_event_queue`.
    /// - `on_resize(width_px, height_px)` runs on the render thread after the output buffers
    ///   took a new size and BEFORE the first present at that size, so the host can stage
    ///   `wp_viewport.set_destination` for the very commit that shows the resized buffer.
    #[cfg(target_os = "linux")]
    RawWindow {
        handles: LinuxRawSurfaceHandles,
        on_resize: Arc<dyn Fn(u32, u32) + Send + Sync>,
    },
    /// Android: the host's `ANativeWindow*` (from its `SurfaceView`/`Surface`).
    /// The GPU renderer creates its Vulkan swapchain on it; Android needs no
    /// display handle. Mirrors the Linux `RawWindow` seam: raw pointers are
    /// stored as integers so the target stays `Send + Sync`.
    ///
    /// # Safety Contract
    /// - `native_window` must stay valid until `EngineHandle::shutdown()` has
    ///   joined the render thread. The host retains one `ANativeWindow_acquire`
    ///   reference for exactly that span and releases it afterwards; it must
    ///   never create a second Vulkan surface on the same window (Android
    ///   allows only one: `ERROR_NATIVE_WINDOW_IN_USE_KHR`).
    /// - `on_resize(width_px, height_px)` runs on the render thread after the
    ///   output buffers took a new size and BEFORE the first present at that
    ///   size (same contract as the Linux `RawWindow` callback).
    /// - Surface invalidation (app switch, screen off, rotation) is signalled
    ///   by the host dropping its window reference and either (a) shutting the
    ///   engine down or (b) re-spawning with the fresh window. In-engine
    ///   `surfaceChanged` resizes go through `EngineCommand::SetViewport`.
    #[cfg(target_os = "android")]
    AndroidNdk {
        native_window: usize,
        on_resize: Arc<dyn Fn(u32, u32) + Send + Sync>,
    },
    /// WASM: the host's `<canvas>` element wrapped in `WasmCanvas` (a `Send + Sync`
    /// wrapper around `HtmlCanvasElement`). The GPU renderer creates a WebGPU
    /// swapchain on it via `wgpu::SurfaceTarget::Canvas`.
    ///
    /// # Safety Contract
    /// - The canvas must stay alive until the engine is shut down. The WASM host
    ///   owns the canvas in a thread-local registry.
    /// - `on_resize(width_px, height_px)` runs after `surface.configure()` at the new
    ///   size (same contract as Linux/Android).
    #[cfg(target_arch = "wasm32")]
    Canvas {
        canvas: WasmCanvas,
        on_resize: Arc<dyn Fn(u32, u32) + Send + Sync>,
    },
    /// Linux X11 (and fallback): the engine renders offscreen and hands every finished frame to
    /// the host (`GtkOverlay` + `GtkDrawingArea`). `width`/`height` are the initial size; the
    /// viewport drives it afterwards.
    #[cfg(target_os = "linux")]
    ExternalFrame {
        sink: Arc<dyn ExternalFrameSink>,
        width: u32,
        height: u32,
    },
    /// macOS: the host's own `CAMetalLayer`, placed below the transparent `WKWebView`. The GPU
    /// renderer creates its Metal swapchain on it. There is no CPU presenter for this target.
    ///
    /// # Safety Contract
    /// - `layer_ptr` must be a live `CAMetalLayer*` that stays valid until
    ///   `EngineHandle::shutdown()` has joined the render thread.
    /// - The host owns the layer's frame and `contentsScale`; the renderer sets its drawable
    ///   size when it configures the surface.
    #[cfg(target_os = "macos")]
    CoreAnimationLayer { layer_ptr: usize },
}

/// Raw Wayland pointers of the canvas surface (`wl_display*`, `wl_surface*`) stored as
/// integers so `SurfaceTarget` stays `Send + Sync`, like `visual_ptr` on Windows. See the safety
/// contract on [`SurfaceTarget::RawWindow`].
#[cfg(target_os = "linux")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LinuxRawSurfaceHandles {
    pub wl_display: usize,
    pub wl_surface: usize,
}

/// Rectangle of a frame that changed since the previous one, in frame pixels.
#[cfg(target_os = "linux")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameDirtyRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[cfg(target_os = "linux")]
impl FrameDirtyRect {
    /// The rect clipped to a `width × height` frame; `None` when nothing is left.
    pub fn clipped(self, width: u32, height: u32) -> Option<Self> {
        let x0 = self.x.min(width);
        let y0 = self.y.min(height);
        let x1 = self.x.saturating_add(self.width).min(width);
        let y1 = self.y.saturating_add(self.height).min(height);
        (x1 > x0 && y1 > y0).then(|| Self { x: x0, y: y0, width: x1 - x0, height: y1 - y0 })
    }

    /// Smallest rect covering both.
    pub fn union(self, other: Self) -> Self {
        let x0 = self.x.min(other.x);
        let y0 = self.y.min(other.y);
        let x1 = self.x.saturating_add(self.width).max(other.x.saturating_add(other.width));
        let y1 = self.y.saturating_add(self.height).max(other.y.saturating_add(other.height));
        Self { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
    }
}

/// A finished frame handed to an [`ExternalFrameSink`]. `bytes` holds `height` rows of
/// `stride` bytes; each pixel is BGRA8 in memory (`0xAARRGGBB` as a little-endian `u32`), which
/// is exactly `cairo::Format::Rgb24` on little-endian hosts, so no channel swap is needed.
#[cfg(target_os = "linux")]
pub struct ExternalFrame<'a> {
    pub bytes: &'a [u8],
    pub stride: usize,
    pub width: u32,
    pub height: u32,
    /// Changed area; `None` means the whole frame changed.
    pub dirty: Option<FrameDirtyRect>,
}

/// Host side of [`SurfaceTarget::ExternalFrame`].
#[cfg(target_os = "linux")]
pub trait ExternalFrameSink: Send + Sync {
    /// Runs on the render thread. Copy what is needed and return quickly: `frame.bytes` is only
    /// borrowed for the call.
    fn present(&self, frame: &ExternalFrame<'_>);
}

impl SurfaceTarget {
    /// True for targets that present into an on-screen window (as opposed to headless tests
    /// and tools). Window targets never fall back to the OS software rasterizer: they get the
    /// CPU compatibility renderer instead.
    #[inline]
    pub fn is_visual(&self) -> bool {
        match self {
            Self::CompositionVisual { .. } => true,
            Self::Headless { .. } => false,
            #[cfg(target_os = "linux")]
            Self::RawWindow { .. } | Self::ExternalFrame { .. } => true,
            #[cfg(target_os = "android")]
            Self::AndroidNdk { .. } => true,
            #[cfg(target_arch = "wasm32")]
            Self::Canvas { .. } => true,
            #[cfg(target_os = "macos")]
            Self::CoreAnimationLayer { .. } => true,
        }
    }

    /// `false` when the CPU renderer cannot show frames on this target, so a GPU failure must
    /// be reported instead of falling back to it (which would leave the canvas blank).
    #[inline]
    pub fn has_cpu_presenter(&self) -> bool {
        match self {
            #[cfg(target_os = "macos")]
            Self::CoreAnimationLayer { .. } => false,
            _ => true,
        }
    }

    /// Helper to construct a `CompositionVisual` target from a raw `*mut c_void`.
    ///
    /// # Safety
    /// Caller must ensure `visual` is a valid non-null `IDCompositionVisual` COM pointer
    /// that outlives the engine handle.
    pub unsafe fn from_composition_visual(
        visual: *mut c_void,
        on_configured: Arc<dyn Fn() -> CompositionCommitStatus + Send + Sync>,
    ) -> Self {
        debug_assert!(!visual.is_null(), "IDCompositionVisual pointer cannot be null");
        Self::CompositionVisual {
            visual_ptr: visual as usize,
            on_configured,
            on_recover_visual: None,
        }
    }

    /// Helper to construct a `CompositionVisual` target with a DirectComposition recovery callback
    /// invoked after DX12 device loss (strictly after the previous swapchain/surface is dropped).
    ///
    /// # Safety
    /// Caller must ensure `visual` and any pointer returned by `on_recover_visual` are valid
    /// non-null `IDCompositionVisual` COM pointers that outlive the engine handle.
    pub unsafe fn from_composition_visual_with_recovery(
        visual: *mut c_void,
        on_configured: Arc<dyn Fn() -> CompositionCommitStatus + Send + Sync>,
        on_recover_visual: Arc<dyn Fn() -> Option<usize> + Send + Sync>,
    ) -> Self {
        debug_assert!(!visual.is_null(), "IDCompositionVisual pointer cannot be null");
        Self::CompositionVisual {
            visual_ptr: visual as usize,
            on_configured,
            on_recover_visual: Some(on_recover_visual),
        }
    }

    /// Invokes `on_recover_visual` (if configured) to validate/recreate the DirectComposition
    /// visual after device loss and updates `visual_ptr` in place when a fresh pointer is returned.
    pub fn recover_visual(&mut self) {
        if let Self::CompositionVisual {
            visual_ptr,
            on_recover_visual: Some(ref cb),
            ..
        } = self
        {
            if let Some(fresh_ptr) = cb() {
                if fresh_ptr != 0 {
                    *visual_ptr = fresh_ptr;
                }
            }
        }
    }
}

#[cfg(test)]
mod modifier_key_tests {
    use super::*;

    #[test]
    fn alt_space_resolves_and_deserializes() {
        let defaults = ModifierKeyBindings::default();
        assert_eq!(defaults.alt_space, ModifierAction::None);

        let custom: ModifierKeyBindings =
            serde_json::from_str(r#"{"altSpace": "rotate"}"#).expect("deserialize altSpace");
        assert_eq!(custom.alt_space, ModifierAction::Rotate);
        assert_eq!(
            custom.resolve_keyboard_chord(true, false, false, true),
            ModifierAction::Rotate
        );
        // Alt+Space bound to Rotate should NOT force 15° snapping while rotating with Alt+Space,
        // while adding Ctrl still enables 15° snapping.
        assert!(!custom.should_snap_rotation_15_deg(true, false, true));
        assert!(custom.should_snap_rotation_15_deg(true, true, true));

        // Default Shift+Space Rotate still snaps when Alt is held.
        assert!(defaults.should_snap_rotation_15_deg(true, false, true));
    }
}
