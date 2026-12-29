//! Live previews of collaborators' in-progress strokes ("drafts").
//!
//! A peer's stroke arrives as `STROKE_START` + `STROKE_CHUNK` points long before its committed
//! tiles (`CODE_TILE_DELTA`). Each stroke is rasterized here into its own sparse 256×256 tiles
//! (coverage accumulated with the brush's flow, without re-accumulating the stroke opacity), and
//! the compositor draws those tiles **at the target layer's position** in the stack:
//! normal brush = source-over (source-atop on alpha-locked layers), eraser = destination-out.
//! Stroke opacity is applied exactly once, when compositing.
//!
//! * [`RemotePeerDraftManager`] — GPU version: paged `Rgba16Float` atlas (16 tiles per page,
//!   created on demand, freed as soon as it is empty — 0 VRAM outside multiplayer), dabs with
//!   spacing / roundness / angle / hardness / pressure-opacity and the brush tip texture.
//! * [`CpuRemoteDraftManager`] — CPU-mode version: sparse 8-bit coverage tiles per stroke,
//!   composited per layer by the CPU viewport compositor.
//!
//! Symmetry (`SymmetryRulerConfig` sent by the author) is expanded on the receiver. Missing /
//! out-of-order chunks never produce NaN or spacing jumps: points are sanitized and the spacing
//! carry is clamped.

use crate::gpu_texture::EngineTextures;
use crate::document::LayerId;
use crate::stroke::{SymmetryBranch, SymmetryRulerConfig};
use crate::tiles::{parse_hex_rgba8, TileCoord, TILE_SIZE};
use bytemuck::{Pod, Zeroable};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::HashMap;
use std::time::Duration;
#[cfg(target_arch = "wasm32")]
use web_time::Instant;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Instant;

/// A draft is dropped this long after `STROKE_FINISH` if its tiles never arrived.
pub const DRAFT_FINISHED_TIMEOUT: Duration = Duration::from_secs(10);
/// A draft with no chunk for this long is dropped (author vanished mid-stroke).
pub const DRAFT_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// Finished strokes kept on layers a modal tool has: at most this many tiles, oldest go first.
const MAX_LANDED_TILES: usize = 512;
/// Guard against a lost-chunk gap turning into millions of dabs.
const MAX_DABS_PER_SEGMENT: usize = 16_384;
/// Tiles per atlas page (16 × 256 × 256 × 8 B = 8 MiB of `Rgba16Float`).
pub const DRAFT_PAGE_LAYERS: u32 = 16;
const DRAFT_PAGE_BYTES: u64 = (DRAFT_PAGE_LAYERS as u64) * (TILE_SIZE * TILE_SIZE * 8) as u64;
const TS: i32 = TILE_SIZE as i32;

/// A single point streamed from a remote collaborator's live stroke chunk.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStrokePoint {
    pub x: f32,
    pub y: f32,
    #[serde(default = "default_one")]
    pub pressure: f32,
    /// The author's computed dab diameter; `<= 0` = derive from `size` and pressure.
    #[serde(default)]
    pub width: f32,
    #[serde(default)]
    pub tilt_x: f32,
    #[serde(default)]
    pub tilt_y: f32,
    #[serde(default)]
    pub twist: f32,
    #[serde(default)]
    pub is_corner: bool,
}

impl RemoteStrokePoint {
    pub fn new(x: f32, y: f32, pressure: f32) -> Self {
        Self {
            x,
            y,
            pressure,
            width: 0.0,
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            is_corner: false,
        }
    }
}

fn default_one() -> f32 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStrokeStartParams {
    pub peer_id: String,
    pub stroke_id: String,
    pub layer_id: LayerId,
    #[serde(default = "default_black")]
    pub color: String,
    #[serde(default = "default_size")]
    pub size: f32,
    #[serde(default = "default_one")]
    pub opacity: f32,
    #[serde(default = "default_hardness")]
    pub hardness: f32,
    #[serde(default)]
    pub is_eraser: bool,
    #[serde(default = "default_true")]
    pub use_pressure_size: bool,
    /// Per-dab density (0..1).
    #[serde(default = "default_one")]
    pub flow: f32,
    /// Dab spacing as a fraction of the dab diameter.
    #[serde(default = "default_spacing")]
    pub spacing: f32,
    /// Minor / major axis ratio of the tip (1 = round).
    #[serde(default = "default_one")]
    pub roundness: f32,
    #[serde(default)]
    pub angle_deg: f32,
    #[serde(default)]
    pub use_pressure_opacity: bool,
    #[serde(default = "default_min_size")]
    pub min_size_factor: f32,
    /// Native tip texture key (`TipTextureCache`); `None` / unknown = antialiased ellipse.
    #[serde(default)]
    pub tip_hash: Option<String>,
    #[serde(default)]
    pub symmetry: Option<SymmetryRulerConfig>,
}

impl RemoteStrokeStartParams {
    /// Minimal round-brush params (tests / fallbacks).
    pub fn basic(peer_id: &str, stroke_id: &str, layer_id: &str, color: &str, size: f32) -> Self {
        Self {
            peer_id: peer_id.to_string(),
            stroke_id: stroke_id.to_string(),
            layer_id: layer_id.to_string(),
            color: color.to_string(),
            size,
            opacity: 1.0,
            hardness: 1.0,
            is_eraser: false,
            use_pressure_size: false,
            flow: 1.0,
            spacing: 0.1,
            roundness: 1.0,
            angle_deg: 0.0,
            use_pressure_opacity: false,
            min_size_factor: 0.1,
            tip_hash: None,
            symmetry: None,
        }
    }
}

fn default_black() -> String {
    "#000000".to_string()
}
fn default_size() -> f32 {
    12.0
}
fn default_hardness() -> f32 {
    0.85
}
fn default_true() -> bool {
    true
}
fn default_spacing() -> f32 {
    0.1
}
fn default_min_size() -> f32 {
    0.1
}

#[inline]
fn finite_or(v: f32, fallback: f32) -> f32 {
    if v.is_finite() {
        v
    } else {
        fallback
    }
}

// ============================================================================
// Shared dab generation
// ============================================================================

/// One stamp of a draft stroke in document space.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DraftDab {
    pub x: f32,
    pub y: f32,
    /// Half of the dab's major axis, document px.
    pub radius: f32,
    /// Dab density (flow × pressure opacity), 0..1.
    pub alpha: f32,
    pub angle_rad: f32,
}

/// Brush parameters of a draft stroke (sanitized).
#[derive(Debug, Clone)]
pub struct DraftBrush {
    pub color_rgb: [f32; 3],
    pub size: f32,
    pub opacity: f32,
    pub flow: f32,
    pub hardness: f32,
    pub spacing: f32,
    pub roundness: f32,
    pub angle_rad: f32,
    pub is_eraser: bool,
    pub use_pressure_size: bool,
    pub use_pressure_opacity: bool,
    pub min_size_factor: f32,
    /// Mirrored / rotated copies (identity excluded).
    pub branches: Vec<SymmetryBranch>,
}

impl DraftBrush {
    pub fn from_params(p: &RemoteStrokeStartParams) -> Self {
        let rgba = parse_hex_rgba8(&p.color).unwrap_or([0, 0, 0, 255]);
        let branches = p
            .symmetry
            .filter(|c| c.is_active())
            .map(|c| c.mirrored_branches())
            .unwrap_or_default();
        Self {
            color_rgb: [
                rgba[0] as f32 / 255.0,
                rgba[1] as f32 / 255.0,
                rgba[2] as f32 / 255.0,
            ],
            size: finite_or(p.size, 12.0).clamp(0.5, 4096.0),
            opacity: finite_or(p.opacity, 1.0).clamp(0.0, 1.0),
            flow: finite_or(p.flow, 1.0).clamp(0.01, 1.0),
            hardness: finite_or(p.hardness, 0.85).clamp(0.0, 1.0),
            spacing: finite_or(p.spacing, 0.1).clamp(0.02, 4.0),
            roundness: finite_or(p.roundness, 1.0).clamp(0.05, 1.0),
            angle_rad: finite_or(p.angle_deg, 0.0).to_radians(),
            is_eraser: p.is_eraser,
            use_pressure_size: p.use_pressure_size,
            use_pressure_opacity: p.use_pressure_opacity,
            min_size_factor: finite_or(p.min_size_factor, 0.1).clamp(0.0, 1.0),
            branches,
        }
    }

    /// Dab diameter at `pt`: the author's width when known, else size × pressure curve.
    pub fn diameter_at(&self, pt: &RemoteStrokePoint) -> f32 {
        if pt.width > 0.0 {
            return pt.width.clamp(0.5, self.size * 4.0 + 1.0);
        }
        if self.use_pressure_size {
            let f = self.min_size_factor + (1.0 - self.min_size_factor) * pt.pressure;
            (self.size * f).max(0.5)
        } else {
            self.size
        }
    }

    pub fn alpha_at(&self, pressure: f32) -> f32 {
        if self.use_pressure_opacity {
            self.flow * pressure.clamp(0.0, 1.0)
        } else {
            self.flow
        }
    }

    fn dab(&self, x: f32, y: f32, diameter: f32, pressure: f32) -> DraftDab {
        DraftDab {
            x,
            y,
            radius: (diameter * 0.5).max(0.25),
            alpha: self.alpha_at(pressure),
            angle_rad: self.angle_rad,
        }
    }

    /// Appends the symmetry copies of `dabs[start..]`.
    pub fn expand_symmetry(&self, dabs: &mut Vec<DraftDab>, start: usize) {
        if self.branches.is_empty() {
            return;
        }
        let end = dabs.len();
        for b in &self.branches {
            for i in start..end {
                let d = dabs[i];
                let (x, y) = b.transform_point(d.x as f64, d.y as f64);
                let (vx, vy) = b.transform_vec(
                    (d.angle_rad as f64).cos(),
                    (d.angle_rad as f64).sin(),
                );
                dabs.push(DraftDab {
                    x: x as f32,
                    y: y as f32,
                    angle_rad: vy.atan2(vx) as f32,
                    ..d
                });
            }
        }
    }
}

/// Sanitizes a wire point: drops non-finite / absurd coordinates, clamps pressure & width.
pub fn sanitize_point(p: &RemoteStrokePoint) -> Option<RemoteStrokePoint> {
    if !p.x.is_finite() || !p.y.is_finite() || p.x.abs() > 1.0e6 || p.y.abs() > 1.0e6 {
        return None;
    }
    let mut q = *p;
    q.pressure = finite_or(p.pressure, 1.0).clamp(0.0, 1.0);
    q.width = finite_or(p.width, 0.0).max(0.0);
    Some(q)
}

/// Spacing state of one draft stroke along its polyline.
#[derive(Debug, Clone, Default)]
pub struct DraftPath {
    last: Option<RemoteStrokePoint>,
    /// Distance walked since the last dab (always in `[0, step]`).
    carry: f32,
}

impl DraftPath {
    pub fn last_point(&self) -> Option<RemoteStrokePoint> {
        self.last
    }

    /// Generates the dabs (symmetry included) for the next points of the stroke.
    pub fn extend(&mut self, brush: &DraftBrush, points: &[RemoteStrokePoint], out: &mut Vec<DraftDab>) {
        let start = out.len();
        for raw in points {
            let Some(pt) = sanitize_point(raw) else {
                continue;
            };
            let Some(prev) = self.last else {
                out.push(brush.dab(pt.x, pt.y, brush.diameter_at(&pt), pt.pressure));
                self.carry = 0.0;
                self.last = Some(pt);
                continue;
            };
            let dx = pt.x - prev.x;
            let dy = pt.y - prev.y;
            let dist = dx.hypot(dy);
            if !(dist > 1e-4) {
                self.last = Some(pt);
                continue;
            }
            let d0 = brush.diameter_at(&prev);
            let d1 = brush.diameter_at(&pt);
            let step_of = |d: f32| (brush.spacing * d).max(0.5);
            let mut step = step_of(d0);
            self.carry = self.carry.clamp(0.0, step);
            let mut s = step - self.carry;
            let mut last_pos: Option<f32> = None;
            let mut n = 0usize;
            while s <= dist && n < MAX_DABS_PER_SEGMENT {
                let t = s / dist;
                let diam = d0 + (d1 - d0) * t;
                let pr = prev.pressure + (pt.pressure - prev.pressure) * t;
                out.push(brush.dab(prev.x + dx * t, prev.y + dy * t, diam, pr));
                last_pos = Some(s);
                step = step_of(diam);
                s += step;
                n += 1;
            }
            self.carry = match last_pos {
                Some(p) if n < MAX_DABS_PER_SEGMENT => (dist - p).clamp(0.0, step),
                Some(_) => 0.0,
                None => (self.carry + dist).clamp(0.0, step),
            };
            self.last = Some(pt);
        }
        brush.expand_symmetry(out, start);
    }
}

/// Doc-space bounds of a dab (rotated ellipse AABB, conservative) + AA margin.
#[inline]
fn dab_extent(d: &DraftDab) -> f32 {
    d.radius + 2.0
}

/// Tile coords a dab touches.
fn dab_tiles(d: &DraftDab, mut f: impl FnMut(TileCoord)) {
    let r = dab_extent(d);
    let tx0 = ((d.x - r).floor() as i32).div_euclid(TS);
    let ty0 = ((d.y - r).floor() as i32).div_euclid(TS);
    let tx1 = ((d.x + r).ceil() as i32).div_euclid(TS);
    let ty1 = ((d.y + r).ceil() as i32).div_euclid(TS);
    for ty in ty0..=ty1 {
        for tx in tx0..=tx1 {
            f(TileCoord::new(tx, ty));
        }
    }
}

/// How a draft combines with its layer's pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DraftComposite {
    /// Normal brush: source-over.
    Over,
    /// Normal brush on an alpha-locked layer: source-atop (layer alpha unchanged).
    Atop,
    /// Eraser: destination-out (`dst * (1 - a·opacity)`).
    DestOut,
}

impl DraftComposite {
    pub fn resolve(is_eraser: bool, alpha_locked: bool) -> Self {
        if is_eraser {
            Self::DestOut
        } else if alpha_locked {
            Self::Atop
        } else {
            Self::Over
        }
    }
}

// ============================================================================
// GPU manager
// ============================================================================

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct DabUniforms {
    tile_origin_doc: [f32; 2],
    _pad: [f32; 2],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct DabInst {
    center_doc: [f32; 2],
    radius: f32,
    hardness: f32,
    color_rgba: [f32; 4],
    angle_rad: f32,
    roundness: f32,
    tip_aspect: f32,
    tip_mode: f32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct ProjUniforms {
    viewport_size_phys: [f32; 2],
    doc_size: [f32; 2],
    pan_css: [f32; 2],
    zoom: f32,
    rotation_rad: f32,
    flip: [f32; 2],
    dpr: f32,
    _pad: f32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct TileInst {
    tile_origin_doc: [f32; 2],
    layer_f: f32,
    opacity: f32,
}

const DAB_WGSL: &str = r#"
struct DabUniforms {
    tile_origin_doc: vec2<f32>,
    _pad: vec2<f32>,
};
@group(0) @binding(0) var<uniform> u: DabUniforms;
@group(1) @binding(0) var tip_tex: texture_2d_array<f32>;
@group(1) @binding(1) var tip_samp: sampler;

struct Inst {
    @location(0) center_doc: vec2<f32>,
    @location(1) radius: f32,
    @location(2) hardness: f32,
    @location(3) color_rgba: vec4<f32>,
    @location(4) angle_rad: f32,
    @location(5) roundness: f32,
    @location(6) tip_aspect: f32,
    @location(7) tip_mode: f32,
};

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) local: vec2<f32>,
    @location(1) hardness: f32,
    @location(2) color_rgba: vec4<f32>,
    @location(3) @interpolate(flat) mode: u32,
    @location(4) minor_px: f32,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: Inst) -> VsOut {
    var corner: vec2<f32>;
    switch (vid) {
        case 0u: { corner = vec2<f32>(-1.0, -1.0); }
        case 1u: { corner = vec2<f32>( 1.0, -1.0); }
        case 2u: { corner = vec2<f32>(-1.0,  1.0); }
        case 3u: { corner = vec2<f32>(-1.0,  1.0); }
        case 4u: { corner = vec2<f32>( 1.0, -1.0); }
        default: { corner = vec2<f32>( 1.0,  1.0); }
    }
    let mode = u32(round(inst.tip_mode));
    var hx = max(inst.radius, 0.25);
    var hy = max(inst.radius * clamp(inst.roundness, 0.05, 1.0), 0.25);
    if (mode != 0u) {
        let a = max(inst.tip_aspect, 0.01);
        if (a >= 1.0) { hy = hy / a; } else { hx = hx * a; }
    }
    let ex = hx + 1.5;
    let ey = hy + 1.5;
    let lp = vec2<f32>(corner.x * ex, corner.y * ey);
    let c = cos(inst.angle_rad);
    let s = sin(inst.angle_rad);
    let world = inst.center_doc + vec2<f32>(lp.x * c - lp.y * s, lp.x * s + lp.y * c);
    let tile_px = world - u.tile_origin_doc;
    var out: VsOut;
    out.pos = vec4<f32>((tile_px.x / 256.0) * 2.0 - 1.0, 1.0 - (tile_px.y / 256.0) * 2.0, 0.0, 1.0);
    out.local = vec2<f32>(lp.x / hx, lp.y / hy);
    out.hardness = clamp(inst.hardness, 0.0, 1.0);
    out.color_rgba = inst.color_rgba;
    out.mode = mode;
    out.minor_px = min(hx, hy);
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    var cov: f32 = 0.0;
    if (in.mode == 0u) {
        let d = length(in.local);
        let aa = 1.0 / max(in.minor_px, 0.5);
        let inner = in.hardness * (1.0 - aa);
        cov = 1.0 - smoothstep(inner, 1.0 + aa, d);
    } else {
        if (abs(in.local.x) > 1.0 || abs(in.local.y) > 1.0) {
            discard;
        }
        let t = textureSampleLevel(tip_tex, tip_samp, in.local * 0.5 + vec2<f32>(0.5), 0, 0.0);
        if (in.mode == 1u) { cov = t.a; } else { cov = t.r; }
    }
    let a = clamp(cov, 0.0, 1.0) * in.color_rgba.a;
    if (a <= 0.0005) {
        discard;
    }
    return vec4<f32>(in.color_rgba.rgb * a, a);
}
"#;

const PROJ_WGSL: &str = r#"
struct ProjUniforms {
    viewport_size_phys: vec2<f32>,
    doc_size: vec2<f32>,
    pan_css: vec2<f32>,
    zoom: f32,
    rotation_rad: f32,
    flip: vec2<f32>,
    dpr: f32,
    _pad: f32,
};
@group(0) @binding(0) var<uniform> u: ProjUniforms;
@group(1) @binding(0) var draft_atlas: texture_2d_array<f32>;
@group(1) @binding(1) var draft_sampler: sampler;

struct TileInst {
    @location(0) tile_origin_doc: vec2<f32>,
    @location(1) layer_f: f32,
    @location(2) opacity: f32,
};

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) doc_coord: vec2<f32>,
    @location(2) @interpolate(flat) layer_i: i32,
    @location(3) @interpolate(flat) opacity: f32,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, inst: TileInst) -> VsOut {
    var uv: vec2<f32>;
    switch (vid) {
        case 0u: { uv = vec2<f32>(0.0, 0.0); }
        case 1u: { uv = vec2<f32>(1.0, 0.0); }
        case 2u: { uv = vec2<f32>(0.0, 1.0); }
        case 3u: { uv = vec2<f32>(0.0, 1.0); }
        case 4u: { uv = vec2<f32>(1.0, 0.0); }
        default: { uv = vec2<f32>(1.0, 1.0); }
    }
    let doc_pos = inst.tile_origin_doc + uv * 256.0;
    let centered = (doc_pos - u.doc_size * 0.5) * u.flip;
    let c = cos(u.rotation_rad);
    let s = sin(u.rotation_rad);
    let rot = vec2<f32>(centered.x * c - centered.y * s, centered.x * s + centered.y * c);
    let screen_phys = (u.pan_css + rot * u.zoom) * u.dpr;
    var out: VsOut;
    out.pos = vec4<f32>(
        (2.0 * screen_phys.x / max(1.0, u.viewport_size_phys.x)) - 1.0,
        1.0 - (2.0 * screen_phys.y / max(1.0, u.viewport_size_phys.y)),
        0.0,
        1.0,
    );
    out.uv = uv;
    out.doc_coord = doc_pos;
    out.layer_i = i32(round(inst.layer_f));
    out.opacity = inst.opacity;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    if (in.doc_coord.x < 0.0 || in.doc_coord.y < 0.0 ||
        in.doc_coord.x >= u.doc_size.x || in.doc_coord.y >= u.doc_size.y) {
        discard;
    }
    let suv = clamp(in.uv, vec2<f32>(0.5 / 256.0), vec2<f32>(255.5 / 256.0));
    let px = textureSampleLevel(draft_atlas, draft_sampler, suv, in.layer_i, 0.0);
    if (px.a <= 0.0005) {
        discard;
    }
    return px * clamp(in.opacity, 0.0, 1.0);
}
"#;

/// Camera / viewport the drafts are projected with this frame (same math as layer tiles).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DraftProjection {
    pub viewport_w: u32,
    pub viewport_h: u32,
    pub doc_w: u32,
    pub doc_h: u32,
    pub pan_x: f32,
    pub pan_y: f32,
    pub zoom: f32,
    pub rotation_rad: f32,
    pub flip: [f32; 2],
    pub dpr: f32,
}

/// A brush tip texture for [`RemotePeerDraftManager::push_chunk`].
pub struct DraftTip<'a> {
    pub view: &'a wgpu::TextureView,
    /// `0` = procedural ellipse, `1` = RGBA8 (alpha), `2`/`3` = R8 alpha.
    pub mode: u32,
    pub aspect_w_over_h: f32,
}

struct DraftPage {
    _tex: wgpu::Texture,
    slice_views: Vec<wgpu::TextureView>,
    proj_bg: wgpu::BindGroup,
    free: Vec<u32>,
}

struct DraftGpu {
    uniform_align: u32,
    sampler: wgpu::Sampler,
    page_bgl: wgpu::BindGroupLayout,
    // Dab rasterization into atlas tiles.
    dab_pipeline: wgpu::RenderPipeline,
    dab_bgl: wgpu::BindGroupLayout,
    tip_bgl: wgpu::BindGroupLayout,
    dab_uniform_buf: wgpu::Buffer,
    dab_uniform_cap: usize,
    dab_bg: wgpu::BindGroup,
    dab_inst_buf: wgpu::Buffer,
    dab_inst_cap: usize,
    fallback_tip_view: wgpu::TextureView,
    _fallback_tip: wgpu::Texture,
    // Projection of atlas tiles into the compositing stack.
    proj_over: wgpu::RenderPipeline,
    proj_atop: wgpu::RenderPipeline,
    proj_dest_out: wgpu::RenderPipeline,
    proj_uniform_buf: wgpu::Buffer,
    proj_bg: wgpu::BindGroup,
    proj_inst_buf: wgpu::Buffer,
    proj_inst_cap: usize,
}

struct DraftSession {
    layer_id: LayerId,
    seq: u64,
    brush: DraftBrush,
    path: DraftPath,
    tip_hash: Option<String>,
    /// Tile -> global atlas slot (`page * DRAFT_PAGE_LAYERS + layer`).
    tiles: HashMap<TileCoord, u32>,
    finished_at: Option<Instant>,
    landed_at: Option<Instant>,
    last_activity: Instant,
}

/// One session's projected tiles for this frame: `(page, first instance, count)` runs.
struct FrameDraw {
    layer_id: LayerId,
    seq: u64,
    is_eraser: bool,
    runs: Vec<(u32, u32, u32)>,
}

/// Manages the GPU drafts of every live remote stroke.
pub struct RemotePeerDraftManager {
    surface_format: wgpu::TextureFormat,
    gpu: Option<DraftGpu>,
    pages: Vec<Option<DraftPage>>,
    sessions: HashMap<(String, String), DraftSession>,
    next_seq: u64,
    revision: u64,
    prepared_revision: Option<u64>,
    frame: Vec<FrameDraw>,
}

impl RemotePeerDraftManager {
    /// No GPU allocation happens until the first remote chunk arrives.
    pub fn new(_device: &wgpu::Device, surface_format: wgpu::TextureFormat) -> Self {
        Self {
            surface_format,
            gpu: None,
            pages: Vec::new(),
            sessions: HashMap::new(),
            next_seq: 0,
            revision: 0,
            prepared_revision: None,
            frame: Vec::new(),
        }
    }

    pub fn active_session_count(&self) -> usize {
        self.sessions.len()
    }

    /// Some stroke already has pixels to show.
    pub fn has_active_drafts(&self) -> bool {
        self.sessions.values().any(|s| !s.tiles.is_empty())
    }

    /// Bumped on every visible change (new dabs, dispose); compositor caches key off it.
    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn layer_has_drafts(&self, layer_id: &str) -> bool {
        self.sessions
            .values()
            .any(|s| s.layer_id == layer_id && !s.tiles.is_empty())
    }

    /// Layer ids that currently show a draft.
    pub fn draft_layer_ids(&self) -> Vec<LayerId> {
        let mut ids: Vec<LayerId> = self
            .sessions
            .values()
            .filter(|s| !s.tiles.is_empty())
            .map(|s| s.layer_id.clone())
            .collect();
        ids.sort();
        ids.dedup();
        ids
    }

    pub fn page_count(&self) -> usize {
        self.pages.iter().filter(|p| p.is_some()).count()
    }

    pub fn tile_count(&self) -> usize {
        self.sessions.values().map(|s| s.tiles.len()).sum()
    }

    pub fn session_tip_hash(&self, peer_id: &str, stroke_id: &str) -> Option<String> {
        self.sessions
            .get(&(peer_id.to_string(), stroke_id.to_string()))
            .and_then(|s| s.tip_hash.clone())
    }

    pub fn start_stroke(&mut self, params: RemoteStrokeStartParams) {
        let key = (params.peer_id.clone(), params.stroke_id.clone());
        self.remove_session(&key);
        let seq = self.next_seq;
        self.next_seq += 1;
        self.sessions.insert(
            key,
            DraftSession {
                layer_id: params.layer_id.clone(),
                seq,
                brush: DraftBrush::from_params(&params),
                path: DraftPath::default(),
                tip_hash: params.tip_hash.clone().filter(|h| !h.is_empty()),
                tiles: HashMap::new(),
                finished_at: None,
                landed_at: None,
                last_activity: Instant::now(),
            },
        );
    }

    fn ensure_gpu(&mut self, device: &wgpu::Device) {
        if self.gpu.is_none() {
            self.gpu = Some(DraftGpu::new(device, self.surface_format));
        }
    }

    fn alloc_slot(&mut self, device: &wgpu::Device) -> u32 {
        for (pi, page) in self.pages.iter_mut().enumerate() {
            if let Some(p) = page {
                if let Some(l) = p.free.pop() {
                    return pi as u32 * DRAFT_PAGE_LAYERS + l;
                }
            }
        }
        let gpu = self.gpu.as_ref().expect("draft gpu initialized");
        let page = DraftPage::new(device, gpu);
        let idx = match self.pages.iter().position(|p| p.is_none()) {
            Some(i) => {
                self.pages[i] = Some(page);
                i
            }
            None => {
                self.pages.push(Some(page));
                self.pages.len() - 1
            }
        };
        let p = self.pages[idx].as_mut().unwrap();
        let l = p.free.pop().unwrap();
        idx as u32 * DRAFT_PAGE_LAYERS + l
    }

    fn free_slots(&mut self, slots: impl IntoIterator<Item = u32>) {
        for slot in slots {
            let pi = (slot / DRAFT_PAGE_LAYERS) as usize;
            let l = slot % DRAFT_PAGE_LAYERS;
            if let Some(Some(p)) = self.pages.get_mut(pi) {
                p.free.push(l);
                if p.free.len() as u32 == DRAFT_PAGE_LAYERS {
                    // Page empty: give its 8 MiB of VRAM back right away.
                    self.pages[pi] = None;
                }
            }
        }
        while matches!(self.pages.last(), Some(None)) {
            self.pages.pop();
        }
    }

    fn remove_session(&mut self, key: &(String, String)) -> bool {
        if let Some(old) = self.sessions.remove(key) {
            let had_pixels = !old.tiles.is_empty();
            self.free_slots(old.tiles.into_values());
            if had_pixels {
                self.revision += 1;
            }
            true
        } else {
            false
        }
    }

    /// Rasterizes the next points of a remote stroke into its draft tiles (one submit).
    pub fn push_chunk(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        peer_id: &str,
        stroke_id: &str,
        points: &[RemoteStrokePoint],
        tip: Option<DraftTip<'_>>,
    ) {
        if points.is_empty() {
            return;
        }
        let key = (peer_id.to_string(), stroke_id.to_string());
        let mut dabs: Vec<DraftDab> = Vec::with_capacity(points.len() * 4);
        let (color_rgb, hardness, roundness) = {
            let Some(sess) = self.sessions.get_mut(&key) else {
                return;
            };
            sess.last_activity = Instant::now();
            let brush = sess.brush.clone();
            sess.path.extend(&brush, points, &mut dabs);
            (brush.color_rgb, brush.hardness, brush.roundness)
        };
        if dabs.is_empty() {
            return;
        }
        self.ensure_gpu(device);

        let (tip_mode, tip_aspect) = match tip.as_ref() {
            Some(t) if t.mode != 0 => (t.mode, finite_or(t.aspect_w_over_h, 1.0).clamp(0.01, 100.0)),
            _ => (0, 1.0),
        };

        // Bin dabs per tile; allocate missing slots.
        let mut bins: HashMap<TileCoord, Vec<DabInst>> = HashMap::new();
        for d in &dabs {
            let inst = DabInst {
                center_doc: [d.x, d.y],
                radius: d.radius,
                hardness,
                color_rgba: [color_rgb[0], color_rgb[1], color_rgb[2], d.alpha],
                angle_rad: d.angle_rad,
                roundness,
                tip_aspect,
                tip_mode: tip_mode as f32,
            };
            dab_tiles(d, |c| bins.entry(c).or_default().push(inst));
        }
        struct Job {
            slot: u32,
            is_new: bool,
            coord: TileCoord,
            start: usize,
            count: u32,
        }
        let mut jobs: Vec<Job> = Vec::with_capacity(bins.len());
        let mut packed: Vec<DabInst> = Vec::with_capacity(dabs.len());
        let mut coords: Vec<TileCoord> = bins.keys().copied().collect();
        coords.sort_by_key(|c| (c.ty, c.tx));
        for coord in coords {
            let list = bins.remove(&coord).unwrap_or_default();
            if list.is_empty() {
                continue;
            }
            let existing = self.sessions.get(&key).and_then(|s| s.tiles.get(&coord).copied());
            let (slot, is_new) = match existing {
                Some(s) => (s, false),
                None => {
                    let s = self.alloc_slot(device);
                    if let Some(sess) = self.sessions.get_mut(&key) {
                        sess.tiles.insert(coord, s);
                    }
                    (s, true)
                }
            };
            jobs.push(Job {
                slot,
                is_new,
                coord,
                start: packed.len(),
                count: list.len() as u32,
            });
            packed.extend_from_slice(&list);
        }
        if jobs.is_empty() {
            return;
        }
        self.revision += 1;

        let gpu = self.gpu.as_mut().unwrap();
        gpu.ensure_dab_capacity(device, packed.len(), jobs.len());
        queue.write_buffer(&gpu.dab_inst_buf, 0, bytemuck::cast_slice(&packed));
        let stride = gpu.uniform_align as usize;
        let u_size = std::mem::size_of::<DabUniforms>();
        let mut staging = vec![0u8; jobs.len() * stride];
        for (i, job) in jobs.iter().enumerate() {
            let u = DabUniforms {
                tile_origin_doc: [(job.coord.tx * TS) as f32, (job.coord.ty * TS) as f32],
                _pad: [0.0; 2],
            };
            staging[i * stride..i * stride + u_size].copy_from_slice(bytemuck::bytes_of(&u));
        }
        queue.write_buffer(&gpu.dab_uniform_buf, 0, &staging);

        let tip_view = tip.as_ref().map(|t| t.view).unwrap_or(&gpu.fallback_tip_view);
        let tip_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-collab-draft-tip-bg"),
            layout: &gpu.tip_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(tip_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&gpu.sampler),
                },
            ],
        });

        let inst_stride = std::mem::size_of::<DabInst>() as u64;
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("ink-collab-draft-dab-enc"),
        });
        for (i, job) in jobs.iter().enumerate() {
            let pi = (job.slot / DRAFT_PAGE_LAYERS) as usize;
            let l = (job.slot % DRAFT_PAGE_LAYERS) as usize;
            let Some(Some(page)) = self.pages.get(pi) else {
                continue;
            };
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("ink-collab-draft-dab-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &page.slice_views[l],
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: if job.is_new {
                            wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
                        } else {
                            wgpu::LoadOp::Load
                        },
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            let b0 = job.start as u64 * inst_stride;
            let b1 = b0 + job.count as u64 * inst_stride;
            pass.set_pipeline(&gpu.dab_pipeline);
            pass.set_bind_group(0, &gpu.dab_bg, &[(i as u32) * gpu.uniform_align]);
            pass.set_bind_group(1, &tip_bg, &[]);
            pass.set_vertex_buffer(0, gpu.dab_inst_buf.slice(b0..b1));
            pass.draw(0..6, 0..job.count);
        }
        queue.submit(Some(enc.finish()));
    }

    /// The author lifted the pen; the draft stays until its tiles land (handoff) or times out.
    pub fn finish_stroke(&mut self, peer_id: &str, stroke_id: &str) {
        if let Some(s) = self
            .sessions
            .get_mut(&(peer_id.to_string(), stroke_id.to_string()))
        {
            s.finished_at = Some(Instant::now());
        }
    }

    /// The tiles of `strokes` are in the document, or wait there for a modal tool.
    pub fn hand_off(&mut self, strokes: &[(String, String)]) {
        let drafts = self
            .sessions
            .iter_mut()
            .map(|(k, s)| (k, s.layer_id.as_str(), s.seq, s.tiles.len(), &mut s.landed_at));
        for k in drafts_to_drop(drafts, strokes) {
            self.remove_session(&k);
        }
    }

    pub fn dispose_stroke(&mut self, peer_id: &str, stroke_id: &str) {
        self.remove_session(&(peer_id.to_string(), stroke_id.to_string()));
    }

    pub fn dispose_peer(&mut self, peer_id: &str) {
        let keys: Vec<(String, String)> = self
            .sessions
            .keys()
            .filter(|(p, _)| p == peer_id)
            .cloned()
            .collect();
        for k in keys {
            self.remove_session(&k);
        }
        self.release_gpu_if_empty();
    }

    /// Drops every draft painted on `layer_id` (layer deleted / cleared).
    pub fn dispose_layer(&mut self, layer_id: &str) {
        let keys: Vec<(String, String)> = self
            .sessions
            .iter()
            .filter(|(_, s)| s.layer_id == layer_id)
            .map(|(k, _)| k.clone())
            .collect();
        for k in keys {
            self.remove_session(&k);
        }
    }

    pub fn clear_all(&mut self) {
        if self.sessions.values().any(|s| !s.tiles.is_empty()) {
            self.revision += 1;
        }
        self.sessions.clear();
        self.pages.clear();
        self.frame.clear();
        self.gpu = None;
    }

    /// Drops pipelines too when no stroke is live (idle trim / peer left).
    pub fn release_gpu_if_empty(&mut self) {
        if self.sessions.is_empty() {
            self.pages.clear();
            self.frame.clear();
            self.gpu = None;
        }
    }

    /// Safety net: drafts whose tiles never arrived (10 s after finish) or whose author went
    /// silent (30 s) disappear on their own. Returns true when something was dropped.
    pub fn expire_stale(&mut self, now: Instant) -> bool {
        let stale: Vec<(String, String)> = self
            .sessions
            .iter_mut()
            .filter_map(|(k, s)| {
                is_stale(&s.layer_id, s.finished_at, &mut s.landed_at, s.last_activity, now).then_some(k)
            })
            .cloned()
            .collect();
        let any = !stale.is_empty();
        for k in stale {
            self.remove_session(&k);
        }
        any
    }

    pub fn allocated_vram_bytes(&self) -> u64 {
        let pages = self.page_count() as u64 * DRAFT_PAGE_BYTES;
        let buffers = self.gpu.as_ref().map_or(0, |g| {
            (g.dab_inst_cap * std::mem::size_of::<DabInst>()
                + g.proj_inst_cap * std::mem::size_of::<TileInst>()
                + g.dab_uniform_cap * g.uniform_align as usize) as u64
        });
        pages + buffers
    }

    /// Uploads this frame's projection uniforms and (when the drafts changed) the tile
    /// instances. Call once per frame before compositing.
    pub fn prepare_frame(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, proj: &DraftProjection) {
        if self.expire_stale(Instant::now()) && self.sessions.is_empty() {
            self.release_gpu_if_empty();
        }
        if !self.has_active_drafts() {
            self.frame.clear();
            self.prepared_revision = Some(self.revision);
            return;
        }
        let Some(gpu) = self.gpu.as_mut() else {
            return;
        };
        let u = ProjUniforms {
            viewport_size_phys: [proj.viewport_w.max(1) as f32, proj.viewport_h.max(1) as f32],
            doc_size: [proj.doc_w.max(1) as f32, proj.doc_h.max(1) as f32],
            pan_css: [proj.pan_x, proj.pan_y],
            zoom: proj.zoom.max(0.0001),
            rotation_rad: proj.rotation_rad,
            flip: proj.flip,
            dpr: proj.dpr.max(0.05),
            _pad: 0.0,
        };
        queue.write_buffer(&gpu.proj_uniform_buf, 0, bytemuck::bytes_of(&u));
        if self.prepared_revision == Some(self.revision) {
            return;
        }
        self.prepared_revision = Some(self.revision);

        let mut order: Vec<&DraftSession> = self.sessions.values().filter(|s| !s.tiles.is_empty()).collect();
        order.sort_by_key(|s| s.seq);
        let mut insts: Vec<TileInst> = Vec::new();
        let mut frame: Vec<FrameDraw> = Vec::with_capacity(order.len());
        for s in order {
            let mut tiles: Vec<(&TileCoord, &u32)> = s.tiles.iter().collect();
            tiles.sort_by_key(|(c, slot)| (**slot / DRAFT_PAGE_LAYERS, c.ty, c.tx));
            let mut runs: Vec<(u32, u32, u32)> = Vec::new();
            for (c, &slot) in tiles {
                let page = slot / DRAFT_PAGE_LAYERS;
                let idx = insts.len() as u32;
                insts.push(TileInst {
                    tile_origin_doc: [(c.tx * TS) as f32, (c.ty * TS) as f32],
                    layer_f: (slot % DRAFT_PAGE_LAYERS) as f32,
                    opacity: s.brush.opacity,
                });
                match runs.last_mut() {
                    Some(r) if r.0 == page => r.2 += 1,
                    _ => runs.push((page, idx, 1)),
                }
            }
            frame.push(FrameDraw {
                layer_id: s.layer_id.clone(),
                seq: s.seq,
                is_eraser: s.brush.is_eraser,
                runs,
            });
        }
        gpu.ensure_proj_capacity(device, insts.len());
        queue.write_buffer(&gpu.proj_inst_buf, 0, bytemuck::cast_slice(&insts));
        self.frame = frame;
    }

    /// Draws the drafts of `layer_id` (in creation order) onto `target` — the layer's own
    /// intermediate surface — with source-over, source-atop (`alpha_locked`) or, for erasers,
    /// destination-out. Returns true when anything was drawn.
    pub fn encode_layer_drafts(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        layer_id: &str,
        target: &wgpu::TextureView,
        viewport_w: u32,
        viewport_h: u32,
        scissor: (u32, u32, u32, u32),
        alpha_locked: bool,
    ) -> bool {
        let Some(gpu) = self.gpu.as_ref() else {
            return false;
        };
        let (sx, sy, sw, sh) = scissor;
        if sw == 0 || sh == 0 || viewport_w == 0 || viewport_h == 0 {
            return false;
        }
        let mut draws: Vec<&FrameDraw> = self.frame.iter().filter(|d| d.layer_id == layer_id).collect();
        if draws.is_empty() {
            return false;
        }
        draws.sort_by_key(|d| d.seq);
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("ink-collab-draft-layer-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: target,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Load,
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        pass.set_viewport(0.0, 0.0, viewport_w as f32, viewport_h as f32, 0.0, 1.0);
        pass.set_scissor_rect(
            sx.min(viewport_w - 1),
            sy.min(viewport_h - 1),
            sw.min(viewport_w - sx.min(viewport_w - 1)),
            sh.min(viewport_h - sy.min(viewport_h - 1)),
        );
        pass.set_bind_group(0, &gpu.proj_bg, &[]);
        pass.set_vertex_buffer(0, gpu.proj_inst_buf.slice(..));
        let mut drew = false;
        for d in draws {
            let pipeline = match DraftComposite::resolve(d.is_eraser, alpha_locked) {
                DraftComposite::Over => &gpu.proj_over,
                DraftComposite::Atop => &gpu.proj_atop,
                DraftComposite::DestOut => &gpu.proj_dest_out,
            };
            pass.set_pipeline(pipeline);
            for &(page, first, count) in &d.runs {
                let Some(Some(p)) = self.pages.get(page as usize) else {
                    continue;
                };
                pass.set_bind_group(1, &p.proj_bg, &[]);
                pass.draw(0..6, first..first + count);
                drew = true;
            }
        }
        drew
    }
}

/// Strokes to drop now that the tiles of `strokes` are here (or that a modal tool ended). On a
/// layer such a tool has, the tiles wait for its end ([`super::LayerHold`]): the draft stays
/// until then, so the peer's stroke does not vanish meanwhile. Each draft: key, layer, creation
/// order, tile count, and since when its tiles are here.
fn drafts_to_drop<'a>(
    drafts: impl Iterator<Item = (&'a (String, String), &'a str, u64, usize, &'a mut Option<Instant>)>,
    strokes: &[(String, String)],
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut kept = Vec::new();
    for (key, layer_id, seq, tiles, landed_at) in drafts {
        if strokes.contains(key) {
            *landed_at = Some(Instant::now());
        }
        if landed_at.is_none() {
            continue;
        }
        if super::is_layer_held(layer_id) {
            kept.push((seq, tiles, key.clone()));
        } else {
            out.push(key.clone());
        }
    }
    kept.sort_unstable_by_key(|k| std::cmp::Reverse(k.0));
    let mut total = 0;
    for (_, tiles, key) in kept {
        total += tiles;
        if total > MAX_LANDED_TILES {
            out.push(key);
        }
    }
    out
}

/// `landed_at` starts counting once the modal tool lets go of the layer.
fn is_stale(
    layer_id: &str,
    finished_at: Option<Instant>,
    landed_at: &mut Option<Instant>,
    last_activity: Instant,
    now: Instant,
) -> bool {
    if let Some(t) = landed_at {
        if super::is_layer_held(layer_id) {
            *t = now;
        }
        return now.saturating_duration_since(*t) > DRAFT_FINISHED_TIMEOUT;
    }
    finished_at.is_some_and(|t| now.saturating_duration_since(t) > DRAFT_FINISHED_TIMEOUT)
        || now.saturating_duration_since(last_activity) > DRAFT_IDLE_TIMEOUT
}

impl DraftPage {
    fn new(device: &wgpu::Device, gpu: &DraftGpu) -> Self {
        let tex = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-collab-draft-page"),
            size: wgpu::Extent3d {
                width: TILE_SIZE as u32,
                height: TILE_SIZE as u32,
                depth_or_array_layers: DRAFT_PAGE_LAYERS,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let array_view = tex.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            base_array_layer: 0,
            array_layer_count: Some(DRAFT_PAGE_LAYERS),
            ..Default::default()
        });
        let slice_views = (0..DRAFT_PAGE_LAYERS)
            .map(|i| {
                tex.create_view(&wgpu::TextureViewDescriptor {
                    dimension: Some(wgpu::TextureViewDimension::D2),
                    base_array_layer: i,
                    array_layer_count: Some(1),
                    ..Default::default()
                })
            })
            .collect();
        let proj_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("ink-collab-draft-page-bg"),
            layout: &gpu.page_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&array_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&gpu.sampler),
                },
            ],
        });
        Self {
            _tex: tex,
            slice_views,
            proj_bg,
            free: (0..DRAFT_PAGE_LAYERS).rev().collect(),
        }
    }
}

fn texture_array_bgl(device: &wgpu::Device, label: &str) -> wgpu::BindGroupLayout {
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some(label),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2Array,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                count: None,
            },
        ],
    })
}

fn uniform_bgl(device: &wgpu::Device, label: &str, size: usize, dynamic: bool) -> wgpu::BindGroupLayout {
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some(label),
        entries: &[wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: dynamic,
                min_binding_size: std::num::NonZeroU64::new(size as u64),
            },
            count: None,
        }],
    })
}

fn uniform_bg(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    buf: &wgpu::Buffer,
    size: usize,
) -> wgpu::BindGroup {
    device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("ink-collab-draft-uniform-bg"),
        layout,
        entries: &[wgpu::BindGroupEntry {
            binding: 0,
            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                buffer: buf,
                offset: 0,
                size: std::num::NonZeroU64::new(size as u64),
            }),
        }],
    })
}

fn vertex_buffer(device: &wgpu::Device, label: &str, bytes: usize) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: Some(label),
        size: bytes.max(16) as u64,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

fn uniform_buffer(device: &wgpu::Device, label: &str, bytes: u64) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: Some(label),
        size: bytes.max(256),
        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

impl DraftGpu {
    fn new(device: &wgpu::Device, surface_format: wgpu::TextureFormat) -> Self {
        let uniform_align = device.limits().min_uniform_buffer_offset_alignment.max(256);
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("ink-collab-draft-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            ..Default::default()
        });
        let page_bgl = texture_array_bgl(device, "ink-collab-draft-page-bgl");
        let tip_bgl = texture_array_bgl(device, "ink-collab-draft-tip-bgl");

        // --- Dab pipeline (into Rgba16Float atlas tiles, premultiplied over).
        let dab_bgl = uniform_bgl(device, "ink-collab-draft-dab-bgl", std::mem::size_of::<DabUniforms>(), true);
        let dab_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-collab-draft-dab-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(DAB_WGSL)),
        });
        let dab_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-collab-draft-dab-pl"),
            bind_group_layouts: &[Some(&dab_bgl), Some(&tip_bgl)],
            immediate_size: 0,
        });
        let f32x = |offset: u64, loc: u32, format: wgpu::VertexFormat| wgpu::VertexAttribute {
            offset,
            shader_location: loc,
            format,
        };
        let dab_attrs = [
            f32x(0, 0, wgpu::VertexFormat::Float32x2),
            f32x(8, 1, wgpu::VertexFormat::Float32),
            f32x(12, 2, wgpu::VertexFormat::Float32),
            f32x(16, 3, wgpu::VertexFormat::Float32x4),
            f32x(32, 4, wgpu::VertexFormat::Float32),
            f32x(36, 5, wgpu::VertexFormat::Float32),
            f32x(40, 6, wgpu::VertexFormat::Float32),
            f32x(44, 7, wgpu::VertexFormat::Float32),
        ];
        let dab_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ink-collab-draft-dab-pipeline"),
            layout: Some(&dab_pl),
            vertex: wgpu::VertexState {
                module: &dab_shader,
                entry_point: Some("vs_main"),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<DabInst>() as u64,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &dab_attrs,
                })],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &dab_shader,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba16Float,
                    blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            multiview_mask: None,
            cache: None,
        });
        let dab_uniform_cap = 64usize;
        let dab_uniform_buf = uniform_buffer(
            device,
            "ink-collab-draft-dab-uniforms",
            dab_uniform_cap as u64 * uniform_align as u64,
        );
        let dab_bg = uniform_bg(device, &dab_bgl, &dab_uniform_buf, std::mem::size_of::<DabUniforms>());
        let dab_inst_cap = 2048usize;
        let dab_inst_buf = vertex_buffer(
            device,
            "ink-collab-draft-dab-insts",
            dab_inst_cap * std::mem::size_of::<DabInst>(),
        );
        let fallback_tip = device.create_engine_texture(&wgpu::TextureDescriptor {
            label: Some("ink-collab-draft-fallback-tip"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let fallback_tip_view = fallback_tip.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            ..Default::default()
        });

        // --- Projection pipelines (atlas tiles -> layer surface in the stack's format).
        let proj_bgl = uniform_bgl(device, "ink-collab-draft-proj-bgl", std::mem::size_of::<ProjUniforms>(), false);
        let proj_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ink-collab-draft-proj-shader"),
            source: wgpu::ShaderSource::Wgsl(Cow::Borrowed(PROJ_WGSL)),
        });
        let proj_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("ink-collab-draft-proj-pl"),
            bind_group_layouts: &[Some(&proj_bgl), Some(&page_bgl)],
            immediate_size: 0,
        });
        let proj_attrs = [
            f32x(0, 0, wgpu::VertexFormat::Float32x2),
            f32x(8, 1, wgpu::VertexFormat::Float32),
            f32x(12, 2, wgpu::VertexFormat::Float32),
        ];
        let make_proj = |label: &str, blend: wgpu::BlendState| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&proj_pl),
                vertex: wgpu::VertexState {
                    module: &proj_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(wgpu::VertexBufferLayout {
                        array_stride: std::mem::size_of::<TileInst>() as u64,
                        step_mode: wgpu::VertexStepMode::Instance,
                        attributes: &proj_attrs,
                    })],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &proj_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: surface_format,
                        blend: Some(blend),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: Default::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        };
        let comp = |src: wgpu::BlendFactor, dst: wgpu::BlendFactor| wgpu::BlendComponent {
            src_factor: src,
            dst_factor: dst,
            operation: wgpu::BlendOperation::Add,
        };
        use wgpu::BlendFactor as F;
        let proj_over = make_proj("ink-collab-draft-proj-over", wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING);
        let proj_atop = make_proj(
            "ink-collab-draft-proj-atop",
            wgpu::BlendState {
                color: comp(F::DstAlpha, F::OneMinusSrcAlpha),
                alpha: comp(F::Zero, F::One),
            },
        );
        let proj_dest_out = make_proj(
            "ink-collab-draft-proj-dest-out",
            wgpu::BlendState {
                color: comp(F::Zero, F::OneMinusSrcAlpha),
                alpha: comp(F::Zero, F::OneMinusSrcAlpha),
            },
        );
        let proj_uniform_buf = uniform_buffer(
            device,
            "ink-collab-draft-proj-uniforms",
            std::mem::size_of::<ProjUniforms>() as u64,
        );
        let proj_bg = uniform_bg(device, &proj_bgl, &proj_uniform_buf, std::mem::size_of::<ProjUniforms>());
        let proj_inst_cap = 256usize;
        let proj_inst_buf = vertex_buffer(
            device,
            "ink-collab-draft-proj-insts",
            proj_inst_cap * std::mem::size_of::<TileInst>(),
        );

        Self {
            uniform_align,
            sampler,
            page_bgl,
            dab_pipeline,
            dab_bgl,
            tip_bgl,
            dab_uniform_buf,
            dab_uniform_cap,
            dab_bg,
            dab_inst_buf,
            dab_inst_cap,
            fallback_tip_view,
            _fallback_tip: fallback_tip,
            proj_over,
            proj_atop,
            proj_dest_out,
            proj_uniform_buf,
            proj_bg,
            proj_inst_buf,
            proj_inst_cap,
        }
    }

    fn ensure_dab_capacity(&mut self, device: &wgpu::Device, insts: usize, jobs: usize) {
        if insts > self.dab_inst_cap {
            self.dab_inst_cap = insts.next_power_of_two();
            self.dab_inst_buf = vertex_buffer(
                device,
                "ink-collab-draft-dab-insts",
                self.dab_inst_cap * std::mem::size_of::<DabInst>(),
            );
        }
        if jobs > self.dab_uniform_cap {
            self.dab_uniform_cap = jobs.next_power_of_two();
            self.dab_uniform_buf = uniform_buffer(
                device,
                "ink-collab-draft-dab-uniforms",
                self.dab_uniform_cap as u64 * self.uniform_align as u64,
            );
            self.dab_bg = uniform_bg(
                device,
                &self.dab_bgl,
                &self.dab_uniform_buf,
                std::mem::size_of::<DabUniforms>(),
            );
        }
    }

    fn ensure_proj_capacity(&mut self, device: &wgpu::Device, insts: usize) {
        if insts > self.proj_inst_cap {
            self.proj_inst_cap = insts.next_power_of_two();
            self.proj_inst_buf = vertex_buffer(
                device,
                "ink-collab-draft-proj-insts",
                self.proj_inst_cap * std::mem::size_of::<TileInst>(),
            );
        }
    }
}

// ============================================================================
// CPU manager (CPU compatibility renderer)
// ============================================================================

const TPX: usize = TILE_SIZE * TILE_SIZE;

struct CpuDraftSession {
    layer_id: LayerId,
    seq: u64,
    brush: DraftBrush,
    path: DraftPath,
    /// Accumulated stroke coverage (0..255) per tile.
    tiles: HashMap<TileCoord, Box<[u8]>>,
    finished_at: Option<Instant>,
    landed_at: Option<Instant>,
    last_activity: Instant,
}

/// CPU-mode drafts: sparse 8-bit coverage tiles per stroke (the stroke color is uniform, so
/// coverage + session color is all the compositor needs — 4× less RAM than RGBA8).
#[derive(Default)]
pub struct CpuRemoteDraftManager {
    sessions: HashMap<(String, String), CpuDraftSession>,
    next_seq: u64,
    revision: u64,
    /// Per LOD-0 tile change counter (any layer), feeding the flattened-tile cache keys.
    tile_versions: HashMap<TileCoord, u64>,
    version_counter: u64,
}

impl CpuRemoteDraftManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn active_session_count(&self) -> usize {
        self.sessions.len()
    }

    pub fn has_active_drafts(&self) -> bool {
        self.sessions.values().any(|s| !s.tiles.is_empty())
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn allocated_bytes(&self) -> usize {
        self.sessions.values().map(|s| s.tiles.len() * TPX).sum()
    }

    pub fn layer_has_drafts(&self, layer_id: &str) -> bool {
        self.sessions
            .values()
            .any(|s| s.layer_id == layer_id && !s.tiles.is_empty())
    }

    fn bump_tiles<'a>(&mut self, coords: impl IntoIterator<Item = &'a TileCoord>) {
        for c in coords {
            self.version_counter += 1;
            self.tile_versions.insert(*c, self.version_counter);
        }
        self.revision += 1;
    }

    fn remove_session(&mut self, key: &(String, String)) {
        if let Some(old) = self.sessions.remove(key) {
            let coords: Vec<TileCoord> = old.tiles.keys().copied().collect();
            if !coords.is_empty() {
                self.bump_tiles(coords.iter());
            }
        }
        if self.sessions.is_empty() {
            // Keep the counters monotonic but forget per-tile entries (no leak).
            self.tile_versions.clear();
        }
    }

    pub fn start_stroke(&mut self, params: RemoteStrokeStartParams) {
        let key = (params.peer_id.clone(), params.stroke_id.clone());
        self.remove_session(&key);
        let seq = self.next_seq;
        self.next_seq += 1;
        self.sessions.insert(
            key,
            CpuDraftSession {
                layer_id: params.layer_id.clone(),
                seq,
                brush: DraftBrush::from_params(&params),
                path: DraftPath::default(),
                tiles: HashMap::new(),
                finished_at: None,
                landed_at: None,
                last_activity: Instant::now(),
            },
        );
    }

    pub fn push_chunk(&mut self, peer_id: &str, stroke_id: &str, points: &[RemoteStrokePoint]) {
        let key = (peer_id.to_string(), stroke_id.to_string());
        let Some(sess) = self.sessions.get_mut(&key) else {
            return;
        };
        sess.last_activity = Instant::now();
        let brush = sess.brush.clone();
        let mut dabs = Vec::with_capacity(points.len() * 4);
        sess.path.extend(&brush, points, &mut dabs);
        if dabs.is_empty() {
            return;
        }
        let mut touched: Vec<TileCoord> = Vec::new();
        for d in &dabs {
            dab_tiles(d, |c| {
                let tile = sess
                    .tiles
                    .entry(c)
                    .or_insert_with(|| vec![0u8; TPX].into_boxed_slice());
                if stamp_dab_cpu(tile, c, d, &brush) && !touched.contains(&c) {
                    touched.push(c);
                }
            });
        }
        sess.tiles.retain(|_, t| t.iter().any(|&a| a != 0));
        if !touched.is_empty() {
            self.bump_tiles(touched.iter());
        }
    }

    pub fn finish_stroke(&mut self, peer_id: &str, stroke_id: &str) {
        if let Some(s) = self
            .sessions
            .get_mut(&(peer_id.to_string(), stroke_id.to_string()))
        {
            s.finished_at = Some(Instant::now());
        }
    }

    /// The tiles of `strokes` are in the document, or wait there for a modal tool.
    pub fn hand_off(&mut self, strokes: &[(String, String)]) {
        let drafts = self
            .sessions
            .iter_mut()
            .map(|(k, s)| (k, s.layer_id.as_str(), s.seq, s.tiles.len(), &mut s.landed_at));
        for k in drafts_to_drop(drafts, strokes) {
            self.remove_session(&k);
        }
    }

    pub fn dispose_stroke(&mut self, peer_id: &str, stroke_id: &str) {
        self.remove_session(&(peer_id.to_string(), stroke_id.to_string()));
    }

    pub fn dispose_peer(&mut self, peer_id: &str) {
        let keys: Vec<(String, String)> = self
            .sessions
            .keys()
            .filter(|(p, _)| p == peer_id)
            .cloned()
            .collect();
        for k in keys {
            self.remove_session(&k);
        }
    }

    pub fn dispose_layer(&mut self, layer_id: &str) {
        let keys: Vec<(String, String)> = self
            .sessions
            .iter()
            .filter(|(_, s)| s.layer_id == layer_id)
            .map(|(k, _)| k.clone())
            .collect();
        for k in keys {
            self.remove_session(&k);
        }
    }

    pub fn clear_all(&mut self) {
        let keys: Vec<(String, String)> = self.sessions.keys().cloned().collect();
        for k in keys {
            self.remove_session(&k);
        }
    }

    pub fn expire_stale(&mut self, now: Instant) -> bool {
        let stale: Vec<(String, String)> = self
            .sessions
            .iter_mut()
            .filter_map(|(k, s)| {
                is_stale(&s.layer_id, s.finished_at, &mut s.landed_at, s.last_activity, now).then_some(k)
            })
            .cloned()
            .collect();
        let any = !stale.is_empty();
        for k in stale {
            self.remove_session(&k);
        }
        any
    }

    /// Cache key contribution of the drafts covering flattened tile `(lod, tx, ty)`.
    pub fn region_version(&self, lod: u8, tx: i32, ty: i32) -> u64 {
        if self.tile_versions.is_empty() {
            return 0;
        }
        let span = 1i32 << lod;
        let (x0, y0) = (tx * span, ty * span);
        let mut h: u64 = 0;
        for (c, v) in &self.tile_versions {
            if c.tx >= x0 && c.tx < x0 + span && c.ty >= y0 && c.ty < y0 + span {
                h = h.wrapping_mul(0x0000_0100_0000_01b3) ^ v.wrapping_add((c.tx as u64) << 20 ^ c.ty as u64);
            }
        }
        h
    }

    /// Composites the drafts of `layer_id` onto one straight-RGBA8 layer tile at `lod`
    /// (`buf` = `TILE_SIZE²×4`). Returns true when a draft touched the tile.
    pub fn apply_to_layer_tile(
        &self,
        layer_id: &str,
        lod: u8,
        tx: i32,
        ty: i32,
        alpha_locked: bool,
        buf: &mut [u8],
    ) -> bool {
        if buf.len() < TPX * 4 {
            return false;
        }
        let span = 1i32 << lod;
        let mut order: Vec<&CpuDraftSession> = self
            .sessions
            .values()
            .filter(|s| {
                s.layer_id == layer_id
                    && s.tiles.keys().any(|c| {
                        c.tx >= tx * span && c.tx < (tx + 1) * span && c.ty >= ty * span && c.ty < (ty + 1) * span
                    })
            })
            .collect();
        if order.is_empty() {
            return false;
        }
        order.sort_by_key(|s| s.seq);
        let step = 1usize << lod;
        let half = step / 2;
        for s in order {
            let mode = DraftComposite::resolve(s.brush.is_eraser, alpha_locked);
            let op = s.brush.opacity;
            let [cr, cg, cb] = s.brush.color_rgb;
            for py in 0..TILE_SIZE {
                // LOD-0 pixel sampled at the centre of this coarse pixel.
                let gy = (ty as i64 * TILE_SIZE as i64 + py as i64) * step as i64 + half as i64;
                let cty = gy.div_euclid(TILE_SIZE as i64) as i32;
                let ly = gy.rem_euclid(TILE_SIZE as i64) as usize;
                let mut cur: Option<(i32, Option<&Box<[u8]>>)> = None;
                for px in 0..TILE_SIZE {
                    let gx = (tx as i64 * TILE_SIZE as i64 + px as i64) * step as i64 + half as i64;
                    let ctx = gx.div_euclid(TILE_SIZE as i64) as i32;
                    let lx = gx.rem_euclid(TILE_SIZE as i64) as usize;
                    let tile = match cur {
                        Some((c, t)) if c == ctx => t,
                        _ => {
                            let t = s.tiles.get(&TileCoord::new(ctx, cty));
                            cur = Some((ctx, t));
                            t
                        }
                    };
                    let Some(tile) = tile else {
                        continue;
                    };
                    let cov = tile[ly * TILE_SIZE + lx];
                    if cov == 0 {
                        continue;
                    }
                    let d = cov as f32 / 255.0 * op;
                    let i = (py * TILE_SIZE + px) * 4;
                    composite_straight_px(&mut buf[i..i + 4], [cr, cg, cb], d, mode);
                }
            }
        }
        true
    }
}

/// One pixel of a straight-alpha RGBA8 layer tile combined with draft coverage `d` (opacity
/// already applied) of color `c`.
#[inline]
pub fn composite_straight_px(px: &mut [u8], c: [f32; 3], d: f32, mode: DraftComposite) {
    let a = px[3] as f32 / 255.0;
    let p = [
        px[0] as f32 / 255.0 * a,
        px[1] as f32 / 255.0 * a,
        px[2] as f32 / 255.0 * a,
    ];
    let (np, na) = match mode {
        DraftComposite::Over => (
            [c[0] * d + p[0] * (1.0 - d), c[1] * d + p[1] * (1.0 - d), c[2] * d + p[2] * (1.0 - d)],
            d + a * (1.0 - d),
        ),
        DraftComposite::Atop => (
            [
                c[0] * d * a + p[0] * (1.0 - d),
                c[1] * d * a + p[1] * (1.0 - d),
                c[2] * d * a + p[2] * (1.0 - d),
            ],
            a,
        ),
        DraftComposite::DestOut => ([p[0] * (1.0 - d), p[1] * (1.0 - d), p[2] * (1.0 - d)], a * (1.0 - d)),
    };
    if na <= 1.0 / 512.0 {
        px.copy_from_slice(&[0, 0, 0, 0]);
        return;
    }
    let to8 = |v: f32| ((v / na).clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
    px[0] = to8(np[0]);
    px[1] = to8(np[1]);
    px[2] = to8(np[2]);
    px[3] = (na.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
}

/// Coverage of a draft dab at `(x, y)` (document px, pixel centre): same ellipse as the GPU
/// shader's procedural tip.
#[inline]
pub fn dab_coverage(d: &DraftDab, brush: &DraftBrush, x: f32, y: f32) -> f32 {
    let hx = d.radius.max(0.25);
    let hy = (d.radius * brush.roundness).max(0.25);
    let (s, c) = d.angle_rad.sin_cos();
    let dx = x - d.x;
    let dy = y - d.y;
    // Rotate into the dab frame (inverse rotation).
    let lx = dx * c + dy * s;
    let ly = -dx * s + dy * c;
    let u = lx / hx;
    let v = ly / hy;
    let dist = (u * u + v * v).sqrt();
    let aa = 1.0 / hx.min(hy).max(0.5);
    let inner = brush.hardness * (1.0 - aa);
    let t = ((dist - inner) / ((1.0 + aa) - inner)).clamp(0.0, 1.0);
    1.0 - t * t * (3.0 - 2.0 * t)
}

/// Accumulates one dab into a coverage tile (`a + d·(1-a)`). Returns true if anything changed.
fn stamp_dab_cpu(tile: &mut [u8], coord: TileCoord, d: &DraftDab, brush: &DraftBrush) -> bool {
    let r = dab_extent(d);
    let ox = (coord.tx * TS) as f32;
    let oy = (coord.ty * TS) as f32;
    let x0 = ((d.x - r - ox).floor().max(0.0)) as usize;
    let y0 = ((d.y - r - oy).floor().max(0.0)) as usize;
    let x1 = ((d.x + r - ox).ceil().min(TILE_SIZE as f32)).max(0.0) as usize;
    let y1 = ((d.y + r - oy).ceil().min(TILE_SIZE as f32)).max(0.0) as usize;
    let mut changed = false;
    for py in y0..y1 {
        for px in x0..x1 {
            let cov = dab_coverage(d, brush, ox + px as f32 + 0.5, oy + py as f32 + 0.5) * d.alpha;
            if cov <= 0.0005 {
                continue;
            }
            let i = py * TILE_SIZE + px;
            let a = tile[i] as f32 / 255.0;
            let na = a + cov * (1.0 - a);
            let v = (na.clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
            if v != tile[i] {
                tile[i] = v;
                changed = true;
            }
        }
    }
    changed
}
