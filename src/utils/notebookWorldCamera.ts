/**
 * Continuous Scroll — Phase 1 (Commit C): World-Space camera mapping.
 *
 * Bridges the pure World Space layout ({@link ../notebookLayout}) and the
 * engine camera model (`pan` = artboard center in viewport CSS px, `zoom` =
 * doc→CSS scale, rotation around the artboard center — see
 * `crates/ink-engine/src/camera.rs` / `canvasToScreen` in `canvasUtils.ts`).
 *
 * The ACTIVE page's World Space rect maps onto the artboard's doc space:
 * a world point `w` is the active page's doc point `w - (pageX, pageY)`.
 * Neighbor pages therefore sit at fixed World Space offsets from the camera
 * anchor, and a seamless active-page handoff only has to re-express `pan`
 * relative to the NEW page's World rect — the World Space view never moves.
 *
 * Pure module: no DOM, no React, no engine. Unit-tested in
 * `src/utils/__tests__/notebookWorldCamera.test.ts`.
 */

import type { CanvasDimensions } from '../types/editor';
import { canvasToScreen } from './canvasUtils';
import type { LayoutSlot, NotebookLayoutMode } from './notebookContracts';
import { DYNAMIC_MIN_ZOOM_FLOOR } from './notebookContracts';
import type { PageWorldRect, WorldBounds, WorldPoint, WorldRect } from './notebookLayout';

/**
 * World-space clamp state consumed by `useCanvasNavigation`'s `clampPan`: when
 * set (Continuous Scroll enabled + a notebook is active), pan is clamped
 * against the multi-page World bounds instead of the single artboard. The
 * bounds are absolute World Space; `activeRect` is the CURRENT active page's
 * World rect (updated by the continuous-scroll hook BEFORE any handoff pan is
 * applied, so the clamp always uses the page the camera is re-expressed around).
 *
 * Phase 2A adds OPTIONAL fields (additive — Phase 1 callers keep working):
 * `minZoom` carries the dynamic zoom floor for the hook's zoom clamp, and
 * `arrangement` + `slots` switch {@link clampPanToWorldClamp} to the
 * arm-aware cross clamp.
 */
export interface NotebookWorldClamp {
  bounds: WorldBounds;
  activeRect: PageWorldRect;
  /** Dynamic zoom floor for notebook mode (Phase 2A; hook-set — consumed by
   *  the hook's zoom clamp, not by the pan clamp). */
  minZoom?: number;
  /** Arrangement strategy of the laid-out world. `'cross'` + `slots` switches
   *  {@link clampPanToWorldClamp} to arm-aware clamping. */
  arrangement?: NotebookLayoutMode;
  /** Slot rects for the arm-aware clamp (cross mode). */
  slots?: LayoutSlot[];
  /** Current camera flip state — BUG #19: the pan clamp must mirror its
   *  offset computation under flipX/flipY or the bounds snap to the wrong
   *  side when the view is reflected. */
  flipX?: boolean;
  flipY?: boolean;
}

/** Structural subset of `CameraTransformState` (useCanvasNavigation). */
export interface WorldCameraState {
  pan: { x: number; y: number };
  zoom: number;
  /** Degrees, around the artboard (active page) center. */
  rotation: number;
  flipX?: boolean;
  flipY?: boolean;
}

/** Default minimum visible strip (viewport CSS px) kept reachable — mirrors
 *  `MIN_VISIBLE_CANVAS_MARGIN_PX` (useCanvasNavigation) / Rust
 *  `MIN_VISIBLE_CANVAS_MARGIN_CSS`. */
export const WORLD_MIN_VISIBLE_MARGIN_PX = 64;

function activePageDims(rect: PageWorldRect): CanvasDimensions {
  return { width: rect.width, height: rect.height };
}

/** World Space center of a page rect. */
export function pageWorldCenter(rect: PageWorldRect): WorldPoint {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

/**
 * Viewport CSS px position of a World Space point under `camera`, given the
 * ACTIVE page's World rect (the artboard shows exactly that page).
 */
export function worldPointToScreen(
  point: WorldPoint,
  camera: WorldCameraState,
  activePageRect: PageWorldRect
): WorldPoint {
  return canvasToScreen(
    point.x - activePageRect.x,
    point.y - activePageRect.y,
    camera.pan,
    camera.zoom,
    camera.rotation,
    activePageDims(activePageRect),
    camera.flipX ?? false,
    camera.flipY ?? false
  );
}

/**
 * World Space point under viewport CSS px `(screen.x, screen.y)` — the
 * inverse of {@link worldPointToScreen}. Viewport-local math mirroring
 * `viewport_css_to_doc` in `crates/ink-engine/src/camera.rs` (the DOM/client
 * `screenToCanvas` additionally folds in interface scale, which lives above
 * this layer).
 */
export function screenToWorldPoint(
  screen: WorldPoint,
  camera: WorldCameraState,
  activePageRect: PageWorldRect
): WorldPoint {
  const rx = screen.x - camera.pan.x;
  const ry = screen.y - camera.pan.y;
  const rad = ((Number.isFinite(camera.rotation) ? camera.rotation : 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const unrotX = rx * cos + ry * sin;
  const unrotY = -rx * sin + ry * cos;
  const fx = camera.flipX ? -1 : 1;
  const fy = camera.flipY ? -1 : 1;
  const zoom = Number.isFinite(camera.zoom) && camera.zoom > 0 ? camera.zoom : 1;
  return {
    x: activePageRect.x + activePageRect.width / 2 + (fx * unrotX) / zoom,
    y: activePageRect.y + activePageRect.height / 2 + (fy * unrotY) / zoom,
  };
}

/**
 * The World Space point at the viewport center — the input for
 * `resolveAnchorPage` hysteresis during pans.
 */
export function viewportCenterToWorld(
  camera: WorldCameraState,
  activePageRect: PageWorldRect,
  viewportW: number,
  viewportH: number
): WorldPoint {
  return screenToWorldPoint({ x: viewportW / 2, y: viewportH / 2 }, camera, activePageRect);
}

/**
 * The viewport rectangle expressed as a World Space AABB (the four viewport
 * corners mapped through the camera, min/max folded) — the input for
 * `getVisiblePages` when building neighbor ghost slots. Correct under any
 * rotation/flip/zoom (the AABB of the rotated viewport footprint).
 */
export function computeViewportWorldRect(
  camera: WorldCameraState,
  activePageRect: PageWorldRect,
  viewportW: number,
  viewportH: number
): WorldRect {
  const corners = [
    screenToWorldPoint({ x: 0, y: 0 }, camera, activePageRect),
    screenToWorldPoint({ x: viewportW, y: 0 }, camera, activePageRect),
    screenToWorldPoint({ x: 0, y: viewportH }, camera, activePageRect),
    screenToWorldPoint({ x: viewportW, y: viewportH }, camera, activePageRect),
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of corners) {
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) continue;
    minX = Math.min(minX, c.x);
    minY = Math.min(minY, c.y);
    maxX = Math.max(maxX, c.x);
    maxY = Math.max(maxY, c.y);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    // Degenerate camera (NaN/Inf pan): fall back to the viewport centered on
    // the active page — the same recovery state clampPanToWorldBounds produces.
    const center = pageWorldCenter(activePageRect);
    return { x: center.x, y: center.y, width: 0, height: 0 };
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * The `pan` that centers the World Space point `target` in the viewport
 * (used by NotebookPageNav page-number clicks to scroll the camera onto a
 * page's World rect without touching zoom/rotation).
 */
export function panToCenterWorldPoint(
  target: WorldPoint,
  camera: WorldCameraState,
  activePageRect: PageWorldRect,
  viewportW: number,
  viewportH: number
): { x: number; y: number } {
  const screen = worldPointToScreen(target, { ...camera, pan: { x: 0, y: 0 } }, activePageRect);
  return { x: viewportW / 2 - screen.x, y: viewportH / 2 - screen.y };
}

/**
 * Seamless active-page handoff — the exact `pan` for the NEW active page so the
 * World Space view stays 0-px visually frozen.
 *
 * `pan` positions the ACTIVE page's World center on screen. Switching the active
 * page from `oldRect` to `newRect` re-expresses every projection around the new
 * page's center, so the pan must compensate by the screen-space offset between
 * the two pages' World centers under the current rotation/zoom/flip:
 *
 *   pan_new = pan_old + zoom · R(rotation) · flip · (newCenter − oldCenter)
 *
 * Pure: `worldPointToScreen(newCenter, pan=0, oldRect)` IS that offset, so the
 * identity `worldPointToScreen(p, camera_old, oldRect) === worldPointToScreen(p,
 * camera_new, newRect)` holds for every World point `p` (0-px visual jump).
 */
export function handoffPanCompensation(
  oldRect: PageWorldRect,
  newRect: PageWorldRect,
  camera: WorldCameraState
): { x: number; y: number } {
  const newCenter = pageWorldCenter(newRect);
  const offset = worldPointToScreen(newCenter, { ...camera, pan: { x: 0, y: 0 } }, oldRect);
  return { x: camera.pan.x + offset.x, y: camera.pan.y + offset.y };
}

/** World bounds re-expressed relative to the active page's World rect. */
export function toActiveRelativeBounds(
  bounds: WorldBounds,
  activeRect: PageWorldRect
): { x: number; y: number; width: number; height: number } {
  return {
    x: bounds.x - activeRect.x,
    y: bounds.y - activeRect.y,
    width: bounds.width,
    height: bounds.height,
  };
}

/** One page rect re-expressed relative to the active page's World rect
 *  (`[x, y, w, h]` — the shape the engine bridge expects). */
export function toActiveRelativeTuple(rect: PageWorldRect, activeRect: PageWorldRect): [number, number, number, number] {
  return [rect.x - activeRect.x, rect.y - activeRect.y, rect.width, rect.height];
}

/** The engine `setWorldLayout` payload: World bounds + active rect, both
 *  active-page-relative (the active page sits at `[0, 0, w, h]` — the engine's
 *  doc space). */
export function buildEngineWorldLayout(
  bounds: WorldBounds,
  activeRect: PageWorldRect
): { bounds: [number, number, number, number]; activeRect: [number, number, number, number] } {
  const rel = toActiveRelativeBounds(bounds, activeRect);
  return {
    bounds: [rel.x, rel.y, rel.width, rel.height],
    activeRect: [0, 0, activeRect.width, activeRect.height],
  };
}

/** One engine neighbor ghost slot (matches `NeighborGhostSlot` in
 *  `wasmEngineClient.ts`; `worldRect` is active-page-relative). */
export interface EngineNeighborSlot {
  pageId: string;
  worldRect: [number, number, number, number];
  /** Straight RGBA paper backdrop (0..1). */
  backdrop: [number, number, number, number];
  opacity: number;
}

/**
 * Builds the engine neighbor ghost slot list for the visible neighbor pages
 * (the active page itself is never a slot), at exact active-page-relative
 * World Space offsets.
 */
export function buildEngineNeighborSlots(
  visiblePages: ReadonlyArray<PageWorldRect>,
  activeRect: PageWorldRect,
  backdropOf: (pageId: string) => [number, number, number, number],
  opacity = 1
): EngineNeighborSlot[] {
  const safeOpacity = Number.isFinite(opacity) && opacity >= 0 ? Math.min(1, opacity) : 1;
  // RGBA components live in 0..1: clamp finite values, default non-finite ones to white.
  const component = (v: number): number =>
    Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
  const slots: EngineNeighborSlot[] = [];
  for (const rect of visiblePages) {
    if (rect.pageId === activeRect.pageId) continue;
    const backdrop = backdropOf(rect.pageId);
    slots.push({
      pageId: rect.pageId,
      worldRect: toActiveRelativeTuple(rect, activeRect),
      backdrop: [
        component(backdrop[0]),
        component(backdrop[1]),
        component(backdrop[2]),
        component(backdrop[3]),
      ],
      opacity: safeOpacity,
    });
  }
  return slots;
}

/**
 * Viewport-relative minimum visible margin for the world-bounds clamp.
 *
 * A flat 64px floor lets the user scroll almost the entire viewport into empty
 * matte past page 1 / the last page (the bounds edge only has to stay 64px on
 * screen). Requiring at least ~35% of the viewport extent (floor 64px, cap half
 * the viewport) keeps overscroll within a reasonable viewport-relative margin:
 * notebook content always covers a meaningful share of the screen at the ends.
 */
export function computeWorldMinVisibleMargin(
  extent: number,
  margin: number = WORLD_MIN_VISIBLE_MARGIN_PX
): number {
  if (!Number.isFinite(extent) || extent <= 0) return margin;
  return Math.min(Math.max(margin, extent * 0.35), extent * 0.5);
}

/**
 * Continuous-Scroll pan clamp: keeps at least `minVisibleMarginPx` (raised to a
 * viewport-relative floor by {@link computeWorldMinVisibleMargin}) of the
 * laid-out multi-page World Space bounds reachable inside the viewport —
 * the world-bounds generalization of `clampPanToViewport` (single artboard).
 *
 * `pan` positions the ACTIVE page's center; the World bounds' center sits at
 * an extra screen-space offset `R(rot)·(zoom·(worldCenter - activeCenter))`,
 * which is folded into the clamp range. Non-finite pan recovers by centering
 * the World bounds; invalid bounds/viewport sanitize only (same contract as
 * `clampPanToViewport`).
 */
export function clampPanToWorldBounds(
  pan: { x: number; y: number },
  zoom: number,
  rotationDeg: number,
  worldBounds: WorldBounds,
  activePageRect: PageWorldRect,
  viewportW: number,
  viewportH: number,
  minVisibleMarginPx: number = WORLD_MIN_VISIBLE_MARGIN_PX,
  flipX: boolean = false,
  flipY: boolean = false
): { x: number; y: number } {
  const hasViewport =
    Number.isFinite(viewportW) &&
    Number.isFinite(viewportH) &&
    viewportW > 0 &&
    viewportH > 0;

  const boundsOk =
    Number.isFinite(worldBounds?.width) &&
    Number.isFinite(worldBounds?.height) &&
    worldBounds.width > 0 &&
    worldBounds.height > 0;
  if (!hasViewport || !boundsOk) {
    // Same contract as `clampPanToViewport`: sanitize non-finite values
    // without constraining coordinates.
    const fallbackX = hasViewport ? viewportW * 0.5 : 0;
    const fallbackY = hasViewport ? viewportH * 0.5 : 0;
    return {
      x: Number.isFinite(pan?.x) ? pan.x : fallbackX,
      y: Number.isFinite(pan?.y) ? pan.y : fallbackY,
    };
  }

  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1.0;
  const safeRot = Number.isFinite(rotationDeg) ? rotationDeg : 0;
  const rad = (safeRot * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // Screen-space offset of the World bounds' center relative to `pan`.
  // BUG #19: mirror the doc-space delta under flipX/flipY so the clamp
  // tracks the reflected view instead of snapping to the un-flipped side.
  const fx = flipX ? -1 : 1;
  const fy = flipY ? -1 : 1;
  const aCenter = pageWorldCenter(activePageRect);
  const wCenter = {
    x: worldBounds.x + worldBounds.width / 2,
    y: worldBounds.y + worldBounds.height / 2,
  };
  const ox = (wCenter.x - aCenter.x) * safeZoom * fx;
  const oy = (wCenter.y - aCenter.y) * safeZoom * fy;
  const offX = ox * cos - oy * sin;
  const offY = ox * sin + oy * cos;

  // Rotated AABB half-extents of the World bounds.
  const halfW = (worldBounds.width * absCos + worldBounds.height * absSin) * 0.5 * safeZoom;
  const halfH = (worldBounds.width * absSin + worldBounds.height * absCos) * 0.5 * safeZoom;

  const margin =
    Number.isFinite(minVisibleMarginPx) && minVisibleMarginPx > 0
      ? minVisibleMarginPx
      : WORLD_MIN_VISIBLE_MARGIN_PX;
  const minVisX = Math.min(computeWorldMinVisibleMargin(viewportW, margin), halfW * 2);
  const minVisY = Math.min(computeWorldMinVisibleMargin(viewportH, margin), halfH * 2);

  // World bounds' screen center = pan + off; clamp it so ≥ minVis stays inside.
  const minPanX = minVisX - halfW - offX;
  const maxPanX = viewportW - minVisX + halfW - offX;
  const minPanY = minVisY - halfH - offY;
  const maxPanY = viewportH - minVisY + halfH - offY;

  // Non-finite pan recovers by centering the World bounds in the viewport
  // (the world-bounds analogue of the single-page viewport-center fallback).
  const recoverX = viewportW * 0.5 - offX;
  const recoverY = viewportH * 0.5 - offY;
  const safeX = Number.isFinite(pan?.x) ? pan.x : recoverX;
  const safeY = Number.isFinite(pan?.y) ? pan.y : recoverY;

  const loX = Math.min(minPanX, maxPanX);
  const hiX = Math.max(minPanX, maxPanX);
  const loY = Math.min(minPanY, maxPanY);
  const hiY = Math.max(minPanY, maxPanY);

  return {
    x: Math.min(hiX, Math.max(loX, safeX)),
    y: Math.min(hiY, Math.max(loY, safeY)),
  };
}

/**
 * Phase 2A — dynamic minimum zoom for notebook mode: the smallest zoom at
 * which the laid-out world box still meaningfully fills the viewport,
 *
 *   max(DYNAMIC_MIN_ZOOM_FLOOR, min(vpW/boxW, vpH/boxH) × 0.85)
 *
 * Notebook mode must never zoom out to 1%: the 0.15 floor
 * ({@link DYNAMIC_MIN_ZOOM_FLOOR}) keeps the world readable even for huge
 * layouts. The 0.85 factor leaves a small matte margin around the fitted
 * world. Non-finite / non-positive inputs degrade to the floor (safe
 * default — never a NaN zoom).
 */
export function computeDynamicMinZoom(
  boxW: number,
  boxH: number,
  viewportW: number,
  viewportH: number
): number {
  const safeBoxW = Number.isFinite(boxW) && boxW > 0 ? boxW : 0;
  const safeBoxH = Number.isFinite(boxH) && boxH > 0 ? boxH : 0;
  const safeVpW = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 0;
  const safeVpH = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 0;
  if (safeBoxW <= 0 || safeBoxH <= 0 || safeVpW <= 0 || safeVpH <= 0) {
    return DYNAMIC_MIN_ZOOM_FLOOR;
  }
  return Math.max(
    DYNAMIC_MIN_ZOOM_FLOOR,
    Math.min(safeVpW / safeBoxW, safeVpH / safeBoxH) * 0.85
  );
}

/**
 * Phase 2A clamp entry point: consumes the full {@link NotebookWorldClamp}.
 * `clampPanToWorldBounds`' own signature is UNCHANGED (Phase 1 contract).
 *
 * - `arrangement !== 'cross'` (or no slots): byte-for-byte the Phase 1 AABB
 *   clamp ({@link clampPanToWorldBounds}).
 * - `arrangement === 'cross'` with slots: ARM-AWARE clamp. The cross layout's
 *   bounding box contains large EMPTY diagonal quadrants; a plain AABB clamp
 *   would let the viewport drift entirely into that matte (the box edges stay
 *   "visible" while the screen shows nothing). Instead the viewport's World
 *   rect must always overlap at least one slot rect; a pan that leaves it
 *   floating over empty matte snaps the viewport center back to the nearest
 *   point of the slot hull (union of slot rects). Rotation is honored (same
 *   rotation-only camera model as `clampPanToWorldBounds`); a non-finite pan
 *   recovers by centering the World bounds (Phase 1 contract).
 */
export function clampPanToWorldClamp(
  pan: { x: number; y: number },
  zoom: number,
  rotationDeg: number,
  clamp: NotebookWorldClamp,
  viewportW: number,
  viewportH: number,
  minVisibleMarginPx: number = WORLD_MIN_VISIBLE_MARGIN_PX
): { x: number; y: number } {
  const armAwareSlots =
    clamp?.arrangement === 'cross' && Array.isArray(clamp.slots) && clamp.slots.length > 0
      ? clamp.slots
      : null;
  // BUG #19: thread the camera flip state through both clamp paths.
  const flipX = clamp?.flipX ?? false;
  const flipY = clamp?.flipY ?? false;
  if (!armAwareSlots) {
    // Phase 1 behavior, byte-for-byte (plus flip awareness).
    return clampPanToWorldBounds(
      pan,
      zoom,
      rotationDeg,
      clamp.bounds,
      clamp.activeRect,
      viewportW,
      viewportH,
      minVisibleMarginPx,
      flipX,
      flipY
    );
  }

  const hasViewport =
    Number.isFinite(viewportW) &&
    Number.isFinite(viewportH) &&
    viewportW > 0 &&
    viewportH > 0;
  const boundsOk =
    Number.isFinite(clamp.bounds?.width) &&
    Number.isFinite(clamp.bounds?.height) &&
    clamp.bounds.width > 0 &&
    clamp.bounds.height > 0;
  if (!hasViewport || !boundsOk) {
    // Same sanitize contract as `clampPanToWorldBounds`.
    const fallbackX = hasViewport ? viewportW * 0.5 : 0;
    const fallbackY = hasViewport ? viewportH * 0.5 : 0;
    return {
      x: Number.isFinite(pan?.x) ? pan.x : fallbackX,
      y: Number.isFinite(pan?.y) ? pan.y : fallbackY,
    };
  }

  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1.0;
  const safeRot = Number.isFinite(rotationDeg) ? rotationDeg : 0;

  // Non-finite pan recovers by centering the World bounds (Phase 1 contract);
  // the AABB clamp then produces a content-overlapping position.
  if (!Number.isFinite(pan?.x) || !Number.isFinite(pan?.y)) {
    return clampPanToWorldBounds(
      pan,
      safeZoom,
      safeRot,
      clamp.bounds,
      clamp.activeRect,
      viewportW,
      viewportH,
      minVisibleMarginPx,
      flipX,
      flipY
    );
  }

  const camera: WorldCameraState = {
    pan: { x: pan.x, y: pan.y },
    zoom: safeZoom,
    rotation: safeRot,
    flipX,
    flipY,
  };
  const worldRect = computeViewportWorldRect(camera, clamp.activeRect, viewportW, viewportH);

  // Valid: the viewport overlaps at least one slot → pan passes through.
  const overlapsSlot = (rect: WorldRect | undefined | null): boolean => {
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return false;
    return (
      worldRect.x < rect.x + rect.width &&
      worldRect.x + worldRect.width > rect.x &&
      worldRect.y < rect.y + rect.height &&
      worldRect.y + worldRect.height > rect.y
    );
  };
  for (const slot of armAwareSlots) {
    if (overlapsSlot(slot?.rect)) {
      return { x: pan.x, y: pan.y };
    }
  }

  // Invalid: the viewport floats over empty matte (deep diagonal drift). Snap
  // the viewport center to the nearest point of the slot hull, then re-express
  // that World point as a pan.
  const center = viewportCenterToWorld(camera, clamp.activeRect, viewportW, viewportH);
  let bestX = center.x;
  let bestY = center.y;
  let bestDist = Infinity;
  for (const slot of armAwareSlots) {
    const rect = slot?.rect;
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) continue;
    const nx = Math.min(Math.max(center.x, rect.x), rect.x + rect.width);
    const ny = Math.min(Math.max(center.y, rect.y), rect.y + rect.height);
    const dist = (center.x - nx) * (center.x - nx) + (center.y - ny) * (center.y - ny);
    if (dist < bestDist) {
      bestDist = dist;
      bestX = nx;
      bestY = ny;
    }
  }
  return panToCenterWorldPoint(
    { x: bestX, y: bestY },
    camera,
    clamp.activeRect,
    viewportW,
    viewportH
  );
}

// ---------------------------------------------------------------------------
// Focus Cross — re-center camera on the active (focus) page
// ---------------------------------------------------------------------------

export interface RecenterCameraInput {
  /** World rect of the page to center on (the focus page in `cross`). */
  rect: PageWorldRect;
  /** Current camera (pan/zoom/rotation source of truth). */
  camera: WorldCameraState;
  /** Zoom to start from (usually the current zoom). */
  currentZoom: number;
  /** Layout-aware minimum zoom (`undefined` → no floor). */
  minZoom: number | undefined;
  /** Viewport size in CSS pixels. */
  viewport: { width: number; height: number };
  /** `true` → fit the whole page; `false` → keep current zoom (clamped). */
  fit: boolean;
}

export interface RecenterCameraResult {
  pan: { x: number; y: number };
  zoom: number;
}

/**
 * Continuous Scroll — Focus Cross auto re-center (pure, testable).
 *
 * Computes the camera state that centers `rect` in the viewport:
 * - `fit` → zoom so the page fits the viewport; otherwise keep `currentZoom`.
 * - The result zoom never drops below `minZoom` (viewport never stranded in
 *   empty matte after a layout switch shrinks the floor).
 * - Pan places the page's world center at the viewport center.
 *
 * Returns `null` when the viewport is invalid (zero/negative size) so callers
 * can skip the re-center instead of producing NaN.
 */
export function computeRecenteredCamera(input: RecenterCameraInput): RecenterCameraResult | null {
  const { rect, camera, currentZoom, minZoom, viewport, fit } = input;
  if (!(viewport.width > 0) || !(viewport.height > 0)) return null;
  let zoom = currentZoom;
  if (fit) {
    zoom = Math.min(
      viewport.width / Math.max(1, rect.width),
      viewport.height / Math.max(1, rect.height)
    );
  }
  if (typeof minZoom === 'number' && Number.isFinite(minZoom) && zoom < minZoom) {
    zoom = minZoom;
  }
  const zoomAt = Number.isFinite(zoom) && zoom > 0 ? zoom : camera.zoom;
  const pan = panToCenterWorldPoint(
    pageWorldCenter(rect),
    { ...camera, zoom: zoomAt },
    rect,
    viewport.width,
    viewport.height
  );
  return { pan, zoom: zoomAt };
}