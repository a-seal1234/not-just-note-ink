//! Exact 2D affine canvas camera math & native 120–240 Hz navigation controller.
//!
//! Matches `formatArtboardTransform` (`src/components/canvasArea/types.ts`),
//! `screenToCanvas` / `canvasToScreen` (`src/utils/canvasUtils.ts`), and
//! `useCanvasNavigation.ts` pixel-for-pixel.

use crate::types::{CameraState, NativeNavGesture, WorldLayoutBounds};

pub const MIN_ZOOM: f32 = 0.001; // 0.1% — mirrors the TS clamp (deep-zoom-out headroom)
pub const MAX_ZOOM: f32 = 256.0; // 25600% — mirrors the TS clamp (deep-zoom-in headroom)
pub const ROTATION_CENTER_DAMP_RADIUS: f32 = 64.0;
/// Minimum visible strip of the artboard (in viewport CSS pixels) kept reachable inside the
/// viewport so accidental panning, scrolling, or anchor-zooming can never lose the canvas
/// into infinite matte void.
pub const MIN_VISIBLE_CANVAS_MARGIN_CSS: f32 = 64.0;

#[inline]
pub fn clamp_zoom(zoom: f32) -> f32 {
    if !zoom.is_finite() {
        1.0
    } else {
        zoom.clamp(MIN_ZOOM, MAX_ZOOM)
    }
}

/// Clamps `(pan_x, pan_y)` in viewport CSS pixels so that at least a generous visible margin
/// of the rotated, zoomed artboard stays reachable inside `[0..viewport_css_w, 0..viewport_css_h]`.
/// Also recovers non-finite (`NaN`/`Inf`) pan values cleanly to the viewport center.
///
/// When viewport or document dimensions are zero/invalid (e.g. before initial layout), only
/// sanitizes non-finite values without constraining coordinates.
#[inline]
pub fn clamp_pan_to_viewport(
    pan_x: f32,
    pan_y: f32,
    zoom: f32,
    rotation_deg: f32,
    doc_width: f32,
    doc_height: f32,
    viewport_css_w: f32,
    viewport_css_h: f32,
) -> (f32, f32) {
    let has_viewport = viewport_css_w.is_finite()
        && viewport_css_h.is_finite()
        && viewport_css_w > 0.0
        && viewport_css_h > 0.0;
    let fallback_x = if has_viewport { viewport_css_w * 0.5 } else { 0.0 };
    let fallback_y = if has_viewport { viewport_css_h * 0.5 } else { 0.0 };

    let safe_x = if pan_x.is_finite() { pan_x } else { fallback_x };
    let safe_y = if pan_y.is_finite() { pan_y } else { fallback_y };

    if !has_viewport
        || !doc_width.is_finite()
        || !doc_height.is_finite()
        || doc_width <= 0.0
        || doc_height <= 0.0
    {
        return (safe_x, safe_y);
    }

    let safe_zoom = clamp_zoom(zoom);
    let safe_rot = if rotation_deg.is_finite() { rotation_deg } else { 0.0 };
    let (sin, cos) = safe_rot.to_radians().sin_cos();
    let abs_cos = cos.abs();
    let abs_sin = sin.abs();

    let half_w = (doc_width * abs_cos + doc_height * abs_sin) * 0.5 * safe_zoom;
    let half_h = (doc_width * abs_sin + doc_height * abs_cos) * 0.5 * safe_zoom;

    let min_vis_x = MIN_VISIBLE_CANVAS_MARGIN_CSS
        .min(half_w * 2.0)
        .min(viewport_css_w * 0.5);
    let min_vis_y = MIN_VISIBLE_CANVAS_MARGIN_CSS
        .min(half_h * 2.0)
        .min(viewport_css_h * 0.5);

    let min_pan_x = min_vis_x - half_w;
    let max_pan_x = viewport_css_w - min_vis_x + half_w;
    let min_pan_y = min_vis_y - half_h;
    let max_pan_y = viewport_css_h - min_vis_y + half_h;

    (
        safe_x.clamp(min_pan_x.min(max_pan_x), max_pan_x.max(min_pan_x)),
        safe_y.clamp(min_pan_y.min(max_pan_y), max_pan_y.max(min_pan_y)),
    )
}

/// Sanitizes non-finite camera fields (`NaN`/`Inf`) and clamps `zoom` and `(pan_x, pan_y)`
/// against the active viewport and document bounds.
#[inline]
pub fn sanitize_camera_state(
    cam: CameraState,
    doc_width: f32,
    doc_height: f32,
    viewport_css_w: f32,
    viewport_css_h: f32,
) -> CameraState {
    let zoom = clamp_zoom(cam.zoom);
    let rotation = if cam.rotation.is_finite() {
        cam.rotation
    } else {
        0.0
    };
    let (pan_x, pan_y) = clamp_pan_to_viewport(
        cam.pan_x,
        cam.pan_y,
        zoom,
        rotation,
        doc_width,
        doc_height,
        viewport_css_w,
        viewport_css_h,
    );
    CameraState {
        pan_x,
        pan_y,
        zoom,
        rotation,
        flip_x: cam.flip_x,
        flip_y: cam.flip_y,
    }
}

/// Continuous-Scroll pan clamp: keeps at least `MIN_VISIBLE_CANVAS_MARGIN_CSS` of the
/// laid-out multi-page World-Space bounds reachable inside the viewport — the
/// world-bounds generalization of [`clamp_pan_to_viewport`] (single artboard).
///
/// `pan` positions the ACTIVE page's center; the World bounds' center sits at an extra
/// screen-space offset `R(rot)·(zoom·(worldCenter - activeCenter))`, which is folded into
/// the clamp range. Non-finite pan recovers by centering the World bounds; invalid
/// bounds/viewport sanitize only (same contract as [`clamp_pan_to_viewport`]).
///
/// Mirrors `clampPanToWorldBounds` in `src/utils/notebookWorldCamera.ts` pixel-for-pixel.
#[inline]
pub fn clamp_pan_to_world_bounds(
    pan_x: f32,
    pan_y: f32,
    zoom: f32,
    rotation_deg: f32,
    world: WorldLayoutBounds,
    viewport_css_w: f32,
    viewport_css_h: f32,
) -> (f32, f32) {
    let has_viewport = viewport_css_w.is_finite()
        && viewport_css_h.is_finite()
        && viewport_css_w > 0.0
        && viewport_css_h > 0.0;
    let bounds = world.bounds;
    let bounds_ok = bounds[2].is_finite()
        && bounds[3].is_finite()
        && bounds[2] > 0.0
        && bounds[3] > 0.0;
    if !has_viewport || !bounds_ok {
        // Same contract as `clamp_pan_to_viewport`: sanitize non-finite values
        // without constraining coordinates.
        let fallback_x = if has_viewport { viewport_css_w * 0.5 } else { 0.0 };
        let fallback_y = if has_viewport { viewport_css_h * 0.5 } else { 0.0 };
        return (
            if pan_x.is_finite() { pan_x } else { fallback_x },
            if pan_y.is_finite() { pan_y } else { fallback_y },
        );
    }

    let safe_zoom = clamp_zoom(zoom);
    let safe_rot = if rotation_deg.is_finite() { rotation_deg } else { 0.0 };
    let (sin, cos) = safe_rot.to_radians().sin_cos();
    let abs_cos = cos.abs();
    let abs_sin = sin.abs();

    // Screen-space offset of the World bounds' center relative to `pan`.
    let active = world.active_rect;
    let a_center_x = active[0] + active[2] * 0.5;
    let a_center_y = active[1] + active[3] * 0.5;
    let w_center_x = bounds[0] + bounds[2] * 0.5;
    let w_center_y = bounds[1] + bounds[3] * 0.5;
    let ox = (w_center_x - a_center_x) * safe_zoom;
    let oy = (w_center_y - a_center_y) * safe_zoom;
    let off_x = ox * cos - oy * sin;
    let off_y = ox * sin + oy * cos;

    // Rotated AABB half-extents of the World bounds.
    let half_w = (bounds[2] * abs_cos + bounds[3] * abs_sin) * 0.5 * safe_zoom;
    let half_h = (bounds[2] * abs_sin + bounds[3] * abs_cos) * 0.5 * safe_zoom;

    let min_vis_x = MIN_VISIBLE_CANVAS_MARGIN_CSS
        .min(half_w * 2.0)
        .min(viewport_css_w * 0.5);
    let min_vis_y = MIN_VISIBLE_CANVAS_MARGIN_CSS
        .min(half_h * 2.0)
        .min(viewport_css_h * 0.5);

    // World bounds' screen center = pan + off; clamp it so >= minVis stays inside.
    let min_pan_x = min_vis_x - half_w - off_x;
    let max_pan_x = viewport_css_w - min_vis_x + half_w - off_x;
    let min_pan_y = min_vis_y - half_h - off_y;
    let max_pan_y = viewport_css_h - min_vis_y + half_h - off_y;

    // Non-finite pan recovers by centering the World bounds in the viewport
    // (the world-bounds analogue of the single-page viewport-center fallback).
    let recover_x = viewport_css_w * 0.5 - off_x;
    let recover_y = viewport_css_h * 0.5 - off_y;
    let safe_x = if pan_x.is_finite() { pan_x } else { recover_x };
    let safe_y = if pan_y.is_finite() { pan_y } else { recover_y };

    let lo_x = min_pan_x.min(max_pan_x);
    let hi_x = max_pan_x.max(min_pan_x);
    let lo_y = min_pan_y.min(max_pan_y);
    let hi_y = max_pan_y.max(min_pan_y);

    (
        hi_x.min(safe_x.max(lo_x)),
        hi_y.min(safe_y.max(lo_y)),
    )
}

/// Sanitizes non-finite camera fields and clamps `pan` against the multi-page
/// World-Space bounds (Continuous Scroll) instead of the single active artboard.
#[inline]
pub fn sanitize_camera_state_world(
    cam: CameraState,
    world: WorldLayoutBounds,
    viewport_css_w: f32,
    viewport_css_h: f32,
) -> CameraState {
    let zoom = clamp_zoom(cam.zoom);
    let rotation = if cam.rotation.is_finite() {
        cam.rotation
    } else {
        0.0
    };
    let (pan_x, pan_y) = clamp_pan_to_world_bounds(
        cam.pan_x,
        cam.pan_y,
        zoom,
        rotation,
        world,
        viewport_css_w,
        viewport_css_h,
    );
    CameraState {
        pan_x,
        pan_y,
        zoom,
        rotation,
        flip_x: cam.flip_x,
        flip_y: cam.flip_y,
    }
}

/// Transforms a document-space point `(doc_x, doc_y)` into viewport-local CSS pixels,
/// matching `canvasToScreen` in `src/utils/canvasUtils.ts` and `formatArtboardTransform`.
#[inline]
pub fn doc_to_viewport_css(
    doc_x: f32,
    doc_y: f32,
    doc_width: f32,
    doc_height: f32,
    cam: &CameraState,
) -> (f32, f32) {
    let fx = if cam.flip_x { -1.0 } else { 1.0 };
    let fy = if cam.flip_y { -1.0 } else { 1.0 };

    let dx = (doc_x - doc_width * 0.5) * fx;
    let dy = (doc_y - doc_height * 0.5) * fy;

    let rad = cam.rotation.to_radians();
    let (sin, cos) = rad.sin_cos();

    let rx = cam.zoom * (dx * cos - dy * sin);
    let ry = cam.zoom * (dx * sin + dy * cos);

    (cam.pan_x + rx, cam.pan_y + ry)
}

/// Transforms viewport-local CSS pixels `(vx, vy)` into document-space pixels,
/// matching `screenToCanvasInto` in `src/utils/canvasUtils.ts` pixel-for-pixel.
#[inline]
pub fn viewport_css_to_doc(
    vx: f32,
    vy: f32,
    doc_width: f32,
    doc_height: f32,
    cam: &CameraState,
) -> (f32, f32) {
    let rx = vx - cam.pan_x;
    let ry = vy - cam.pan_y;

    let rad = cam.rotation.to_radians();
    let (sin, cos) = rad.sin_cos();

    let unrot_x = rx * cos + ry * sin;
    let unrot_y = -rx * sin + ry * cos;

    let fx = if cam.flip_x { -1.0 } else { 1.0 };
    let fy = if cam.flip_y { -1.0 } else { 1.0 };
    let safe_zoom = cam.zoom.max(MIN_ZOOM);

    (
        doc_width * 0.5 + (fx * unrot_x) / safe_zoom,
        doc_height * 0.5 + (fy * unrot_y) / safe_zoom,
    )
}

/// Continuous, branch-cut-free signed angular delta (degrees) around `center` with
/// smoothstep radial damping inside `ROTATION_CENTER_DAMP_RADIUS` (64px).
/// Matches `computeSmoothRotationDelta` in `src/hooks/useCanvasNavigation.ts`.
pub fn compute_smooth_rotation_delta(
    prev_x: f32,
    prev_y: f32,
    cur_x: f32,
    cur_y: f32,
    center_x: f32,
    center_y: f32,
) -> f32 {
    let v1x = prev_x - center_x;
    let v1y = prev_y - center_y;
    let v2x = cur_x - center_x;
    let v2y = cur_y - center_y;

    let r1 = v1x.hypot(v1y);
    let r2 = v2x.hypot(v2y);
    if r1 < 1e-4 || r2 < 1e-4 {
        return 0.0;
    }

    let cross = v1x * v2y - v1y * v2x;
    let dot = v1x * v2x + v1y * v2y;
    let raw_deg = cross.atan2(dot).to_degrees();

    let min_r = r1.min(r2);
    if min_r >= ROTATION_CENTER_DAMP_RADIUS {
        return raw_deg;
    }
    let t = (min_r / ROTATION_CENTER_DAMP_RADIUS).clamp(0.0, 1.0);
    let smooth_gain = t * t * (3.0 - 2.0 * t);
    raw_deg * smooth_gain
}

#[derive(Debug, Clone)]
enum ActiveGestureState {
    Pan {
        start_css_x: f32,
        start_css_y: f32,
        start_pan_x: f32,
        start_pan_y: f32,
    },
    Rotate {
        last_css_x: f32,
        last_css_y: f32,
        start_rotation: f32,
        total_delta_deg: f32,
        start_pan_x: f32,
        start_pan_y: f32,
        center_x: f32,
        center_y: f32,
    },
    ZoomDrag {
        start_css_x: f32,
        anchor_x: f32,
        anchor_y: f32,
        start_zoom: f32,
        start_pan_x: f32,
        start_pan_y: f32,
    },
}

/// Stateful native camera navigation controller executed directly on the engine thread.
#[derive(Debug, Default)]
pub struct NativeCameraNavigator {
    active: Option<ActiveGestureState>,
}

impl NativeCameraNavigator {
    #[inline]
    pub fn is_active(&self) -> bool {
        self.active.is_some()
    }

    pub fn cancel(&mut self) {
        self.active = None;
    }

    pub fn begin(
        &mut self,
        gesture: NativeNavGesture,
        local_css_x: f32,
        local_css_y: f32,
        viewport_css_w: f32,
        viewport_css_h: f32,
        cam: &CameraState,
    ) {
        if !local_css_x.is_finite() || !local_css_y.is_finite() {
            return;
        }
        let start_pan_x = if cam.pan_x.is_finite() {
            cam.pan_x
        } else {
            viewport_css_w * 0.5
        };
        let start_pan_y = if cam.pan_y.is_finite() {
            cam.pan_y
        } else {
            viewport_css_h * 0.5
        };
        let start_rotation = if cam.rotation.is_finite() {
            cam.rotation
        } else {
            0.0
        };
        self.active = Some(match gesture {
            NativeNavGesture::Pan => ActiveGestureState::Pan {
                start_css_x: local_css_x,
                start_css_y: local_css_y,
                start_pan_x,
                start_pan_y,
            },
            NativeNavGesture::Rotate => ActiveGestureState::Rotate {
                last_css_x: local_css_x,
                last_css_y: local_css_y,
                start_rotation,
                total_delta_deg: 0.0,
                start_pan_x,
                start_pan_y,
                center_x: viewport_css_w * 0.5,
                center_y: viewport_css_h * 0.5,
            },
            NativeNavGesture::ZoomDrag => ActiveGestureState::ZoomDrag {
                start_css_x: local_css_x,
                anchor_x: local_css_x,
                anchor_y: local_css_y,
                start_zoom: clamp_zoom(cam.zoom),
                start_pan_x,
                start_pan_y,
            },
        });
    }

    /// Updates camera in-place for a drag motion. Returns `true` if the camera changed.
    pub fn update(
        &mut self,
        local_css_x: f32,
        local_css_y: f32,
        snap_15_deg: bool,
        cam: &mut CameraState,
    ) -> bool {
        if !local_css_x.is_finite() || !local_css_y.is_finite() {
            return false;
        }
        let Some(state) = self.active.as_mut() else {
            return false;
        };

        match state {
            ActiveGestureState::Pan {
                start_css_x,
                start_css_y,
                start_pan_x,
                start_pan_y,
            } => {
                let dx = local_css_x - *start_css_x;
                let dy = local_css_y - *start_css_y;
                let next_x = *start_pan_x + dx;
                let next_y = *start_pan_y + dy;
                let changed = (next_x - cam.pan_x).abs() > 1e-4 || (next_y - cam.pan_y).abs() > 1e-4;
                cam.pan_x = next_x;
                cam.pan_y = next_y;
                changed
            }
            ActiveGestureState::Rotate {
                last_css_x,
                last_css_y,
                start_rotation,
                total_delta_deg,
                start_pan_x,
                start_pan_y,
                center_x,
                center_y,
            } => {
                let diff = compute_smooth_rotation_delta(
                    *last_css_x,
                    *last_css_y,
                    local_css_x,
                    local_css_y,
                    *center_x,
                    *center_y,
                );
                *last_css_x = local_css_x;
                *last_css_y = local_css_y;
                *total_delta_deg += diff;

                let mut next_rot = *start_rotation + *total_delta_deg;
                if snap_15_deg {
                    next_rot = (next_rot / 15.0).round() * 15.0;
                }
                let d_rad = (next_rot - *start_rotation).to_radians();
                let (sin, cos) = d_rad.sin_cos();
                let rx = *start_pan_x - *center_x;
                let ry = *start_pan_y - *center_y;
                let next_pan_x = *center_x + rx * cos - ry * sin;
                let next_pan_y = *center_y + rx * sin + ry * cos;
                let changed = (next_rot - cam.rotation).abs() > 1e-4
                    || (next_pan_x - cam.pan_x).abs() > 1e-4
                    || (next_pan_y - cam.pan_y).abs() > 1e-4;
                cam.rotation = next_rot;
                cam.pan_x = next_pan_x;
                cam.pan_y = next_pan_y;
                changed
            }
            ActiveGestureState::ZoomDrag {
                start_css_x,
                anchor_x,
                anchor_y,
                start_zoom,
                start_pan_x,
                start_pan_y,
            } => {
                let dx = local_css_x - *start_css_x;
                let next_zoom = clamp_zoom(*start_zoom * (dx * 0.007).exp());
                let ratio = next_zoom / (*start_zoom).max(MIN_ZOOM);
                let next_pan_x = *anchor_x - (*anchor_x - *start_pan_x) * ratio;
                let next_pan_y = *anchor_y - (*anchor_y - *start_pan_y) * ratio;
                let changed = (next_zoom - cam.zoom).abs() > 1e-5
                    || (next_pan_x - cam.pan_x).abs() > 1e-4
                    || (next_pan_y - cam.pan_y).abs() > 1e-4;
                cam.zoom = next_zoom;
                cam.pan_x = next_pan_x;
                cam.pan_y = next_pan_y;
                changed
            }
        }
    }

    pub fn end(&mut self) -> bool {
        self.active.take().is_some()
    }

    /// Applies mouse-wheel zoom anchored at `(anchor_css_x, anchor_css_y)`.
    /// Matches `useCanvasNavigation.ts` (`Math.exp(-delta * 0.0018)`).
    pub fn apply_wheel_zoom(
        anchor_css_x: f32,
        anchor_css_y: f32,
        delta_y: f32,
        cam: &mut CameraState,
    ) -> bool {
        if !anchor_css_x.is_finite() || !anchor_css_y.is_finite() || !delta_y.is_finite() {
            return false;
        }
        let current_zoom = clamp_zoom(cam.zoom);
        let factor = (-delta_y.clamp(-2000.0, 2000.0) * 0.0018).exp();
        let next_zoom = clamp_zoom(current_zoom * factor);
        if (next_zoom - current_zoom).abs() <= 1e-5 {
            return false;
        }
        let ratio = next_zoom / current_zoom;
        cam.pan_x = anchor_css_x - (anchor_css_x - cam.pan_x) * ratio;
        cam.pan_y = anchor_css_y - (anchor_css_y - cam.pan_y) * ratio;
        cam.zoom = next_zoom;
        true
    }

    /// Applies mouse-wheel scroll panning (used when wheel mode is `scroll`).
    pub fn apply_wheel_scroll(
        delta_x: f32,
        delta_y: f32,
        shift_held: bool,
        cam: &mut CameraState,
    ) -> bool {
        if !delta_x.is_finite() || !delta_y.is_finite() {
            return false;
        }
        let scroll_x = if shift_held { delta_y } else { delta_x };
        let scroll_y = if shift_held { 0.0 } else { delta_y };
        if scroll_x.abs() < 1e-5 && scroll_y.abs() < 1e-5 {
            return false;
        }
        cam.pan_x -= scroll_x;
        cam.pan_y -= scroll_y;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_camera_roundtrip_matches_format_artboard_transform_all_combinations() {
        let doc_w = 2400.0;
        let doc_h = 1600.0;
        let cases = [
            CameraState {
                pan_x: 640.0,
                pan_y: 420.0,
                zoom: 1.0,
                rotation: 0.0,
                flip_x: false,
                flip_y: false,
            },
            CameraState {
                pan_x: 512.5,
                pan_y: 384.25,
                zoom: 2.75,
                rotation: 37.5,
                flip_x: true,
                flip_y: false,
            },
            CameraState {
                pan_x: -120.0,
                pan_y: 890.0,
                zoom: 0.15,
                rotation: -142.25,
                flip_x: false,
                flip_y: true,
            },
            CameraState {
                pan_x: 1024.0,
                pan_y: 768.0,
                zoom: 16.0,
                rotation: 180.0,
                flip_x: true,
                flip_y: true,
            },
        ];

        let points = [
            (0.0, 0.0),
            (doc_w, doc_h),
            (doc_w * 0.5, doc_h * 0.5),
            (317.25, 1189.75),
        ];

        for cam in &cases {
            for &(dx, dy) in &points {
                let (vx, vy) = doc_to_viewport_css(dx, dy, doc_w, doc_h, cam);
                let (rx, ry) = viewport_css_to_doc(vx, vy, doc_w, doc_h, cam);
                assert!(
                    (rx - dx).abs() < 1e-3 && (ry - dy).abs() < 1e-3,
                    "roundtrip mismatch for cam={cam:?} pt=({dx},{dy}) -> ({vx},{vy}) -> ({rx},{ry})"
                );
            }
        }
    }

    #[test]
    fn test_document_center_maps_to_pan() {
        let cam = CameraState {
            pan_x: 412.5,
            pan_y: 298.75,
            zoom: 3.5,
            rotation: 63.0,
            flip_x: true,
            flip_y: true,
        };
        let (vx, vy) = doc_to_viewport_css(1000.0, 500.0, 2000.0, 1000.0, &cam);
        assert!((vx - 412.5).abs() < 1e-4);
        assert!((vy - 298.75).abs() < 1e-4);
    }

    #[test]
    fn test_wheel_zoom_preserves_anchor_point_in_document_space() {
        let mut cam = CameraState {
            pan_x: 500.0,
            pan_y: 350.0,
            zoom: 1.25,
            rotation: 22.0,
            flip_x: true,
            flip_y: false,
        };
        let anchor_x = 610.0;
        let anchor_y = 240.0;
        let before = viewport_css_to_doc(anchor_x, anchor_y, 1920.0, 1080.0, &cam);
        assert!(NativeCameraNavigator::apply_wheel_zoom(
            anchor_x, anchor_y, -120.0, &mut cam
        ));
        let after = viewport_css_to_doc(anchor_x, anchor_y, 1920.0, 1080.0, &cam);
        assert!((before.0 - after.0).abs() < 1e-3);
        assert!((before.1 - after.1).abs() < 1e-3);
    }

    #[test]
    fn test_smooth_rotation_delta_damps_near_center() {
        let far = compute_smooth_rotation_delta(200.0, 0.0, 0.0, 200.0, 0.0, 0.0);
        assert!((far - 90.0).abs() < 1e-3);
        let near = compute_smooth_rotation_delta(16.0, 0.0, 0.0, 16.0, 0.0, 0.0);
        assert!(near > 0.0 && near < far * 0.3);
    }

    #[test]
    fn test_navigator_pan_update_returns_false_on_stationary_packets() {
        let mut cam = CameraState {
            pan_x: 400.0,
            pan_y: 300.0,
            zoom: 1.0,
            rotation: 0.0,
            flip_x: false,
            flip_y: false,
        };
        let mut nav = NativeCameraNavigator::default();
        nav.begin(NativeNavGesture::Pan, 100.0, 100.0, 800.0, 600.0, &cam);
        // Stationary packet at exact start coordinates must not mark camera dirty
        assert!(!nav.update(100.0, 100.0, false, &mut cam));
        // Actual pan movement returns true and updates pan
        assert!(nav.update(145.0, 120.0, false, &mut cam));
        assert!((cam.pan_x - 445.0).abs() < 1e-4);
        assert!((cam.pan_y - 320.0).abs() < 1e-4);
        // Repeated stationary packet at new position returns false
        assert!(!nav.update(145.0, 120.0, false, &mut cam));
        assert!(nav.end());
    }

    #[test]
    fn test_clamp_pan_to_viewport_prevents_losing_canvas_offscreen() {
        // 4K canvas (3840x2160) at 31.2% zoom inside a 1000x650 viewport
        let doc_w = 3840.0;
        let doc_h = 2160.0;
        let zoom = 0.312;
        let vp_w = 1000.0;
        let vp_h = 650.0;

        // Extreme negative/positive pan attempts are clamped so at least 64px of artboard remains visible
        let (cx_neg, cy_neg) =
            clamp_pan_to_viewport(-50_000.0, -50_000.0, zoom, 0.0, doc_w, doc_h, vp_w, vp_h);
        let half_w = doc_w * 0.5 * zoom;
        let half_h = doc_h * 0.5 * zoom;
        assert!(
            cx_neg + half_w >= MIN_VISIBLE_CANVAS_MARGIN_CSS - 1e-3,
            "canvas right edge must stay >= 64px inside left viewport edge"
        );
        assert!(
            cy_neg + half_h >= MIN_VISIBLE_CANVAS_MARGIN_CSS - 1e-3,
            "canvas bottom edge must stay >= 64px inside top viewport edge"
        );

        let (cx_pos, cy_pos) =
            clamp_pan_to_viewport(50_000.0, 50_000.0, zoom, 0.0, doc_w, doc_h, vp_w, vp_h);
        assert!(
            cx_pos - half_w <= vp_w - MIN_VISIBLE_CANVAS_MARGIN_CSS + 1e-3,
            "canvas left edge must stay <= vp_w - 64px"
        );
        assert!(
            cy_pos - half_h <= vp_h - MIN_VISIBLE_CANVAS_MARGIN_CSS + 1e-3,
            "canvas top edge must stay <= vp_h - 64px"
        );

        // Tiny zoomed-out canvas (1% zoom -> 38.4x21.6px) stays fully inside viewport
        let (cx_tiny, cy_tiny) =
            clamp_pan_to_viewport(-10_000.0, 10_000.0, 0.01, 0.0, doc_w, doc_h, vp_w, vp_h);
        let tiny_hw = doc_w * 0.5 * 0.01;
        let tiny_hh = doc_h * 0.5 * 0.01;
        assert!(cx_tiny - tiny_hw >= -1e-3);
        assert!(cy_tiny + tiny_hh <= vp_h + 1e-3);
    }

    /// Two stacked A4 pages (2480x3508, gap 28) => World bounds [0, 0, 2480, 7044].
    fn two_page_world() -> WorldLayoutBounds {
        WorldLayoutBounds {
            bounds: [0.0, 0.0, 2480.0, 7044.0],
            active_rect: [0.0, 0.0, 2480.0, 3508.0],
        }
    }

    #[test]
    fn test_clamp_pan_to_world_bounds_allows_travel_across_neighbor_pages() {
        let world = two_page_world();
        let zoom = 0.25;
        let vp_w = 1000.0;
        let vp_h = 800.0;

        // Scrolling DOWN toward page 2 means decreasing pan.y. The single-page clamp
        // would stop at 64 - 3508*0.5*0.25 = -374.5; the world clamp must allow much
        // farther (world half-height = 7044*0.5*0.25 = 880.5, bounds-center offset
        // oy = (3522 - 1754) * 0.25 = 442 => min_pan_y = 64 - 880.5 - 442 = -1258.5).
        let (cx, cy) = clamp_pan_to_world_bounds(0.0, -100_000.0, zoom, 0.0, world, vp_w, vp_h);
        assert!((cy - (-1258.5)).abs() < 1e-2, "got pan_y={cy}");
        assert!(cx.abs() < 1e-3, "x is symmetric, got {cx}");
        // ...and strictly beyond the single-page limit (the whole point of continuous scroll).
        let (sx, sy) =
            clamp_pan_to_viewport(0.0, -100_000.0, zoom, 0.0, 2480.0, 3508.0, vp_w, vp_h);
        assert!(cy < sy - 100.0, "world clamp {cy} must exceed single-page {sy}");

        // Scrolling back up: max_pan_y = 800 - 64 + 880.5 - 442 = 1174.5.
        let (_, cy_max) = clamp_pan_to_world_bounds(0.0, 100_000.0, zoom, 0.0, world, vp_w, vp_h);
        assert!((cy_max - 1174.5).abs() < 1e-2, "got pan_y={cy_max}");

        // At the clamp extreme the World bounds' bottom edge sits exactly at the
        // 64px minimum-visible margin: cy + off_y + half_h == 64.
        let off_y = (3522.0 - 1754.0) * zoom;
        let half_h = 7044.0 * 0.5 * zoom;
        assert!(
            (cy + off_y + half_h - MIN_VISIBLE_CANVAS_MARGIN_CSS).abs() < 1e-2,
            "world bounds bottom edge should rest at the min-visible margin, got {}",
            cy + off_y + half_h
        );
        let _ = sx;
    }

    #[test]
    fn test_clamp_pan_to_world_bounds_nan_recovers_centering_world_bounds() {
        let world = two_page_world();
        let zoom = 0.25;
        let vp_w = 1000.0;
        let vp_h = 800.0;
        // off = (0, (3522-1754)*0.25) = (0, 442); recover = viewport center - off.
        let (cx, cy) =
            clamp_pan_to_world_bounds(f32::NAN, f32::NAN, zoom, 0.0, world, vp_w, vp_h);
        assert!((cx - (vp_w * 0.5)).abs() < 1e-3, "got {cx}");
        assert!((cy - (vp_h * 0.5 - 442.0)).abs() < 1e-2, "got {cy}");
        // The World bounds' center now sits exactly at the viewport center.
        let off_y = (3522.0 - 1754.0) * zoom;
        assert!((cy + off_y - vp_h * 0.5).abs() < 1e-2);
    }

    #[test]
    fn test_clamp_pan_to_world_bounds_invalid_inputs_sanitize_only() {
        // Zero-size world bounds => sanitize only, no constraint.
        let bad = WorldLayoutBounds {
            bounds: [0.0, 0.0, 0.0, 100.0],
            active_rect: [0.0, 0.0, 2480.0, 3508.0],
        };
        let (cx, cy) = clamp_pan_to_world_bounds(123.0, -456.0, 0.5, 0.0, bad, 800.0, 600.0);
        assert!((cx - 123.0).abs() < 1e-4);
        assert!((cy - (-456.0)).abs() < 1e-4);
        // NaN pan with invalid bounds => viewport-center fallback (same contract as
        // clamp_pan_to_viewport).
        let (nx, ny) = clamp_pan_to_world_bounds(f32::NAN, f32::NAN, 0.5, 0.0, bad, 800.0, 600.0);
        assert!((nx - 400.0).abs() < 1e-3);
        assert!((ny - 300.0).abs() < 1e-3);
    }

    #[test]
    fn test_clamp_pan_to_world_bounds_matches_single_page_when_world_equals_active() {
        // World bounds == active page rect => identical clamp range to the legacy
        // single-artboard clamp (zero behavior change for non-notebook documents).
        let world = WorldLayoutBounds {
            bounds: [100.0, -50.0, 1920.0, 1080.0],
            active_rect: [100.0, -50.0, 1920.0, 1080.0],
        };
        for &zoom in &[0.1f32, 0.312, 1.0, 4.0] {
            for &rot in &[0.0f32, 37.0, 90.0] {
                for &probe in &[-50_000.0f32, -1234.5, 0.0, 999.0, 50_000.0] {
                    let (wx, wy) =
                        clamp_pan_to_world_bounds(probe, probe * 0.7, zoom, rot, world, 1000.0, 650.0);
                    let (sx, sy) = clamp_pan_to_viewport(
                        probe,
                        probe * 0.7,
                        zoom,
                        rot,
                        1920.0,
                        1080.0,
                        1000.0,
                        650.0,
                    );
                    assert!((wx - sx).abs() < 1e-2 && (wy - sy).abs() < 1e-2,
                        "zoom={zoom} rot={rot} probe={probe}: world=({wx},{wy}) single=({sx},{sy})");
                }
            }
        }
    }

    #[test]
    fn test_sanitize_camera_state_world_clamps_and_sanitizes() {
        let world = two_page_world();
        let broken = CameraState {
            pan_x: f32::NAN,
            pan_y: f32::INFINITY,
            zoom: f32::NAN,
            rotation: f32::NEG_INFINITY,
            flip_x: true,
            flip_y: false,
        };
        let clean = sanitize_camera_state_world(broken, world, 1000.0, 800.0);
        assert!(clean.pan_x.is_finite() && clean.pan_y.is_finite());
        assert!((clean.zoom - 1.0).abs() < 1e-4);
        assert_eq!(clean.rotation, 0.0);
        assert!(clean.flip_x);
        // +Inf pan is non-finite => recovers by centering the World bounds (same
        // contract as the TS `clampPanToWorldBounds`): recover_y = 400 - off_y(1768)
        // = -1368, which lies inside [min_pan_y=-5226, max_pan_y=2490].
        assert!((clean.pan_y - (-1368.0)).abs() < 1.0, "got {}", clean.pan_y);
    }

    #[test]
    fn test_sanitize_camera_state_recovers_nan_and_infinity() {
        let broken = CameraState {
            pan_x: f32::NAN,
            pan_y: f32::INFINITY,
            zoom: f32::NAN,
            rotation: f32::NEG_INFINITY,
            flip_x: true,
            flip_y: false,
        };
        let clean = sanitize_camera_state(broken, 1920.0, 1080.0, 1200.0, 800.0);
        assert!(clean.pan_x.is_finite());
        assert!(clean.pan_y.is_finite());
        assert!((clean.pan_x - 600.0).abs() < 1e-3);
        assert!((clean.pan_y - 400.0).abs() < 1e-3);
        assert!((clean.zoom - 1.0).abs() < 1e-4);
        assert_eq!(clean.rotation, 0.0);
        assert!(clean.flip_x);
        assert!(!clean.flip_y);
    }
}
