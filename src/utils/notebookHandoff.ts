/**
 * Continuous Scroll — Phase 3: cross-page handoff PURE math.
 *
 * Slot-aware handoff + cross-page continuous stroke continuation. This module
 * is intentionally free of React/engine/DOM imports (type-only imports from
 * the locked contracts + layout modules are erased at runtime), so the
 * pointer-handler hot path and the unit tests can consume it everywhere.
 *
 * Contents:
 *  - Slot hit-test by world point (ALL slots, exact rect containment,
 *    deterministic tie-break) — `cross` layouts repeat pageIds at different
 *    rects, so handoffs must key on the EXACT hit slot, never the
 *    first-matching pageId ({@link hitTestSlotAtWorldPoint}).
 *  - Stroke/boundary intersection math (segment vs page rect exit boundary,
 *    ray vs rect entry boundary) for the clip-commit + replay anchors.
 *  - pageGap detection (point inside the gap band between two slot rects).
 *  - Fixed-capacity, allocation-light pointer-point buffering
 *    ({@link StrokePointBuffer}) + pressure/tilt/twist interpolation.
 *  - Slot-aware pan compensation ({@link handoffPanCompensationForSlot}) —
 *    mirrors `handoffPanCompensation` from notebookWorldCamera with the
 *    destination slot's rect (self-contained copy; the module stays pure).
 *  - The cross-page handoff SEQUENCING orchestrator
 *    ({@link runCrossPageStrokeHandoff}): clip-commit → buffer → handoff →
 *    replay, with every async dependency injected (unit-testable without
 *    jsdom/engine).
 *  - The module-level stroke-handoff seam
 *    ({@link setNotebookStrokeHandoffContext} / {@link getNotebookStrokeHandoffContext})
 *    the continuous-scroll hook registers into and the pointer handlers read
 *    from. Plain state — no React/engine imports — so importing this module
 *    from the pointer hot path is side-effect-free in every environment.
 *
 * Camera math mirrors `screenToWorldPoint` / `worldPointToScreen` /
 * `handoffPanCompensation` (notebookWorldCamera.ts) and `canvasToScreen`
 * (canvasUtils.ts) PIXEL-FOR-PIXEL; the unit tests cross-check the mirror
 * against the real implementations.
 */

import type { LayoutSlot } from './notebookContracts';
import type { NotebookWorldLayout, PageWorldRect, WorldPoint, WorldRect } from './notebookLayout';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Fixed capacity of the cross-page stroke point buffer (ring semantics: when
 * full, the OLDEST points are overwritten — at 240 Hz that is ~8.5 s of
 * buffered stroke, far beyond any engine page switch).
 */
export const CROSS_PAGE_STROKE_BUFFER_CAPACITY = 2048;

/**
 * Upper bound for the engine-side document switch completion signal. A
 * pending handoff that has not landed within this window fails (the buffered
 * replay is dropped; the origin stroke stays committed at the boundary).
 */
export const HANDOFF_COMPLETION_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// Structural types (kept local so this module imports nothing at runtime)
// ---------------------------------------------------------------------------

/** Structural subset of the engine camera model (see WorldCameraState). */
export interface HandoffWorldCamera {
  pan: { x: number; y: number };
  zoom: number;
  /** Degrees, around the active page center. */
  rotation: number;
  flipX?: boolean;
  flipY?: boolean;
}

/** Pen state sampled at one instant (pressure/tilt/twist). */
export interface PenStateSnapshot {
  pressure: number;
  tiltX: number;
  tiltY: number;
  twist: number;
}

/** One buffered pointer point (client CSS px + pen state + timestamp). */
export interface BufferedPenPoint {
  clientX: number;
  clientY: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  twist: number;
  timestampMs: number;
}

/** A replay sample emitted by the handoff orchestrator (pen-bridge phase). */
export interface ReplayPenPoint extends BufferedPenPoint {
  /** 1 = stroke down (destination entry), 2 = move, 3 = stroke up. */
  phase: 1 | 2 | 3;
}

/**
 * The world frame at REPLAY time (post-handoff): the compensated camera, the
 * destination-anchored active rect, and the viewport element's client origin.
 * Buffered client positions are camera-invariant across the 0-px handoff
 * (freeze identity), so re-projecting them through this frame yields the same
 * world points they had under the pre-handoff frame.
 */
export interface HandoffWorldFrame {
  camera: HandoffWorldCamera;
  activeRect: PageWorldRect;
  viewportLeft: number;
  viewportTop: number;
}

// ---------------------------------------------------------------------------
// Camera mirrors (self-contained — pixel-for-pixel copies of the pure math)
// ---------------------------------------------------------------------------

function safeZoom(zoom: number): number {
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

function safeRotationRad(rotation: number): number {
  return ((Number.isFinite(rotation) ? rotation : 0) * Math.PI) / 180;
}

/**
 * World Space point under viewport CSS px `(screen.x, screen.y)` — mirror of
 * `screenToWorldPoint` (notebookWorldCamera.ts).
 */
export function worldPointFromScreenPoint(
  screen: WorldPoint,
  camera: HandoffWorldCamera,
  activeRect: PageWorldRect
): WorldPoint {
  const rx = screen.x - camera.pan.x;
  const ry = screen.y - camera.pan.y;
  const rad = safeRotationRad(camera.rotation);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const unrotX = rx * cos + ry * sin;
  const unrotY = -rx * sin + ry * cos;
  const fx = camera.flipX ? -1 : 1;
  const fy = camera.flipY ? -1 : 1;
  const zoom = safeZoom(camera.zoom);
  return {
    x: activeRect.x + activeRect.width / 2 + (fx * unrotX) / zoom,
    y: activeRect.y + activeRect.height / 2 + (fy * unrotY) / zoom,
  };
}

/**
 * Viewport CSS px position of a World Space point — mirror of
 * `worldPointToScreen` (notebookWorldCamera.ts), which delegates to
 * `canvasToScreen` (canvasUtils.ts).
 */
export function screenPointFromWorldPoint(
  point: WorldPoint,
  camera: HandoffWorldCamera,
  activeRect: PageWorldRect
): WorldPoint {
  const fx = camera.flipX ? -1 : 1;
  const fy = camera.flipY ? -1 : 1;
  const dx = (point.x - activeRect.x - activeRect.width / 2) * fx;
  const dy = (point.y - activeRect.y - activeRect.height / 2) * fy;
  const rad = safeRotationRad(camera.rotation);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const zoom = safeZoom(camera.zoom);
  return {
    x: camera.pan.x + zoom * (dx * cos - dy * sin),
    y: camera.pan.y + zoom * (dx * sin + dy * cos),
  };
}

/**
 * Slot-aware pan compensation — the exact `pan` for the NEW active page so the
 * World Space view stays 0-px visually frozen, mirroring
 * `handoffPanCompensation` (notebookWorldCamera.ts) with the destination
 * SLOT's rect as `newRect`. In `cross` layouts the same pageId appears in
 * multiple slots at different rects; callers that hit-tested a specific slot
 * MUST compensate against that slot's rect (never the page's primary rect) or
 * the viewport jumps by the cell delta.
 */
export function handoffPanCompensationForSlot(
  oldRect: PageWorldRect,
  slot: LayoutSlot,
  camera: HandoffWorldCamera
): { x: number; y: number } {
  const rect = slot?.rect;
  if (!rect) return { x: camera.pan.x, y: camera.pan.y };
  const newCenter = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  // offset = worldPointToScreen(newCenter, pan=0, oldRect) — the screen-space
  // delta between the two centers under the current rotation/zoom/flip.
  const offset = screenPointFromWorldPoint(newCenter, { ...camera, pan: { x: 0, y: 0 } }, oldRect);
  return { x: camera.pan.x + offset.x, y: camera.pan.y + offset.y };
}

// ---------------------------------------------------------------------------
// Slot hit-testing
// ---------------------------------------------------------------------------

/**
 * The slot whose rect contains the world point — scans ALL slots (not just
 * the focus window) with exact half-open containment (`[min, max)`, matching
 * `hitTestPageAtWorldPoint`'s convention). Deterministic tie-break: the FIRST
 * slot in layout order (slot rects never overlap in any arrangement, so a
 * true tie is impossible; the order keeps the result reproducible).
 *
 * Returns null when the point falls in a page gap / outside the layout.
 */
export function hitTestSlotAtWorldPoint(
  worldX: number,
  worldY: number,
  slots: ReadonlyArray<LayoutSlot>
): LayoutSlot | null {
  if (!Number.isFinite(worldX) || !Number.isFinite(worldY)) return null;
  for (const slot of slots) {
    const rect = slot?.rect;
    if (!rect) continue;
    if (
      worldX >= rect.x &&
      worldX < rect.x + rect.width &&
      worldY >= rect.y &&
      worldY < rect.y + rect.height
    ) {
      return slot;
    }
  }
  return null;
}

/** A layout slot's rect re-expressed as a `PageWorldRect` (handoff input). */
export function slotRectToPageWorldRect(slot: LayoutSlot): PageWorldRect {
  return {
    pageId: slot.pageId,
    index: slot.pageIndex,
    x: slot.rect.x,
    y: slot.rect.y,
    width: slot.rect.width,
    height: slot.rect.height,
  };
}

/** Rect geometry equality (x/y/width/height — identity fields ignored). */
export function isSameWorldRect(a: WorldRect, b: WorldRect): boolean {
  return (
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
  );
}

/** Half-open containment (`[min, max)` — same convention as the hit-tests). */
export function isWorldPointInsideRect(x: number, y: number, rect: WorldRect): boolean {
  return (
    x >= rect.x &&
    x < rect.x + rect.width &&
    y >= rect.y &&
    y < rect.y + rect.height
  );
}

// ---------------------------------------------------------------------------
// Stroke / boundary intersection math
// ---------------------------------------------------------------------------

/**
 * The exit point where the segment `from → to` leaves `rect`'s boundary.
 * `from` must be inside (or on) the rect and `to` outside it (the caller
 * hit-tested both ends). Returns null when the segment stays fully inside
 * (no crossing) or the inputs are degenerate. Slab (Liang-Barsky) method —
 * exact for axis-aligned rects under any stroke direction.
 */
export function segmentRectExitPoint(
  from: WorldPoint,
  to: WorldPoint,
  rect: WorldRect
): WorldPoint | null {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  if (dx === 0 && dy === 0) return null;
  const minX = rect.x;
  const maxX = rect.x + rect.width;
  const minY = rect.y;
  const maxY = rect.y + rect.height;
  let tEnter = 0;
  let tExit = 1;
  if (dx !== 0) {
    let t1 = (minX - from.x) / dx;
    let t2 = (maxX - from.x) / dx;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tEnter) tEnter = t1;
    if (t2 < tExit) tExit = t2;
  } else if (from.x < minX || from.x > maxX) {
    return null;
  }
  if (dy !== 0) {
    let t1 = (minY - from.y) / dy;
    let t2 = (maxY - from.y) / dy;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tEnter) tEnter = t1;
    if (t2 < tExit) tExit = t2;
  } else if (from.y < minY || from.y > maxY) {
    return null;
  }
  if (tExit < tEnter) return null;
  if (tExit >= 1) return null; // fully inside — no exit crossing
  return { x: from.x + tExit * dx, y: from.y + tExit * dy };
}

/**
 * The entry point where the ray `origin + t·dir` (t ≥ 0) first meets
 * `rect`'s boundary. Returns the origin itself when it already lies inside
 * the rect, or null when the ray misses (parallel-outside / no intersection).
 */
export function rayRectEntryPoint(
  origin: WorldPoint,
  dir: WorldPoint,
  rect: WorldRect
): WorldPoint | null {
  const dx = dir.x;
  const dy = dir.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  const minX = rect.x;
  const maxX = rect.x + rect.width;
  const minY = rect.y;
  const maxY = rect.y + rect.height;
  let tMin = -Infinity;
  let tMax = Infinity;
  if (dx !== 0) {
    let t1 = (minX - origin.x) / dx;
    let t2 = (maxX - origin.x) / dx;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
  } else if (origin.x < minX || origin.x > maxX) {
    return null;
  }
  if (dy !== 0) {
    let t1 = (minY - origin.y) / dy;
    let t2 = (maxY - origin.y) / dy;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
  } else if (origin.y < minY || origin.y > maxY) {
    return null;
  }
  if (!(tMax >= tMin)) return null; // miss
  if (tMin <= 0) {
    // Origin inside the rect — the entry point IS the origin.
    return tMax >= 0 ? { x: origin.x, y: origin.y } : null;
  }
  return { x: origin.x + tMin * dx, y: origin.y + tMin * dy };
}

/** The point of `rect` nearest to `point` (clamped; on-boundary when outside). */
export function closestPointOnRect(rect: WorldRect, point: WorldPoint): WorldPoint {
  return {
    x: Math.min(Math.max(point.x, rect.x), rect.x + rect.width),
    y: Math.min(Math.max(point.y, rect.y), rect.y + rect.height),
  };
}

/**
 * The destination slot's ENTRY boundary point for a crossing stroke: the ray
 * from the origin exit point along the stroke direction, intersected with the
 * destination rect; falls back to the nearest boundary point when the ray
 * misses (the stroke curves away across the gap). The replay always starts
 * here — never at the raw origin exit point.
 */
export function computeSlotEntryBoundaryPoint(
  exitWorld: WorldPoint,
  dirWorld: WorldPoint,
  destRect: WorldRect
): WorldPoint {
  const hit = rayRectEntryPoint(exitWorld, dirWorld, destRect);
  if (hit) return hit;
  return closestPointOnRect(destRect, exitWorld);
}

// ---------------------------------------------------------------------------
// pageGap detection
// ---------------------------------------------------------------------------

/**
 * True when `point` lies inside the gap band between two adjacent slot rects:
 * the rects must be separated by a positive band (≤ `pageGap` — the immediate
 * gap, not a multi-page distance) along one axis, and the point must sit
 * inside that band's lateral overlap. Band edges are inclusive (measure-zero
 * boundary shared with the page rects themselves).
 */
export function isPointInGapBetweenRects(
  point: WorldPoint,
  rectA: WorldRect,
  rectB: WorldRect,
  pageGap: number
): boolean {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  const gapCap = Number.isFinite(pageGap) && pageGap > 0 ? pageGap : Infinity;

  // Vertical adjacency (A above B, or B above A).
  for (const [upper, lower] of [
    [rectA, rectB],
    [rectB, rectA],
  ] as Array<[WorldRect, WorldRect]>) {
    const upperBottom = upper.y + upper.height;
    const lowerTop = lower.y;
    const bandHeight = lowerTop - upperBottom;
    if (bandHeight <= 0 || bandHeight > gapCap) continue;
    const overlapMinX = Math.max(upper.x, lower.x);
    const overlapMaxX = Math.min(upper.x + upper.width, lower.x + lower.width);
    if (
      overlapMaxX > overlapMinX &&
      point.x >= overlapMinX &&
      point.x <= overlapMaxX &&
      point.y >= upperBottom &&
      point.y <= lowerTop
    ) {
      return true;
    }
  }

  // Horizontal adjacency (A left of B, or B left of A).
  for (const [left, right] of [
    [rectA, rectB],
    [rectB, rectA],
  ] as Array<[WorldRect, WorldRect]>) {
    const leftRight = left.x + left.width;
    const rightLeft = right.x;
    const bandWidth = rightLeft - leftRight;
    if (bandWidth <= 0 || bandWidth > gapCap) continue;
    const overlapMinY = Math.max(left.y, right.y);
    const overlapMaxY = Math.min(left.y + left.height, right.y + right.height);
    if (
      overlapMaxY > overlapMinY &&
      point.y >= overlapMinY &&
      point.y <= overlapMaxY &&
      point.x >= leftRight &&
      point.x <= rightLeft
    ) {
      return true;
    }
  }

  return false;
}

/**
 * The slot on the far side of the pageGap when `point` sits inside the gap
 * band between `activeRect` and that slot's rect. Scans ALL slots (not just
 * the focus window); skips the slot sharing `activeRect`'s geometry; first
 * match in layout order (gap bands around one rect are disjoint, so at most
 * one slot can match). The caller decides what to do with same-pageId
 * targets (cross arms repeating the active page are NOT handoff targets).
 */
export function findGapTargetSlot(
  point: WorldPoint,
  activeRect: WorldRect,
  slots: ReadonlyArray<LayoutSlot>,
  pageGap: number
): LayoutSlot | null {
  for (const slot of slots) {
    const rect = slot?.rect;
    if (!rect) continue;
    if (isSameWorldRect(rect, activeRect)) continue;
    if (isPointInGapBetweenRects(point, activeRect, rect, pageGap)) return slot;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Pointer-point buffering (fixed capacity, allocation-light, ref-friendly)
// ---------------------------------------------------------------------------

const BUFFER_STRIDE = 7; // clientX, clientY, pressure, tiltX, tiltY, twist, timestampMs

/**
 * Ring buffer of pointer points captured during the async handoff window.
 * Pre-allocated Float64Array — `push` performs ZERO allocations (hot path);
 * `drain` allocates once per crossing (cold path). When full, the oldest
 * points are overwritten (ring semantics — the buffer spans ~8.5 s of
 * 240 Hz stroke, far beyond any engine page switch).
 */
export class StrokePointBuffer {
  private readonly data: Float64Array;
  private readonly capacity: number;
  private head = 0;
  private count = 0;

  constructor(capacity: number = CROSS_PAGE_STROKE_BUFFER_CAPACITY) {
    const cap =
      Number.isFinite(capacity) && capacity > 0
        ? Math.floor(capacity)
        : CROSS_PAGE_STROKE_BUFFER_CAPACITY;
    this.capacity = cap;
    this.data = new Float64Array(cap * BUFFER_STRIDE);
  }

  push(
    clientX: number,
    clientY: number,
    pressure: number,
    tiltX: number,
    tiltY: number,
    twist: number,
    timestampMs: number
  ): void {
    const base = this.head * BUFFER_STRIDE;
    this.data[base] = clientX;
    this.data[base + 1] = clientY;
    this.data[base + 2] = pressure;
    this.data[base + 3] = tiltX;
    this.data[base + 4] = tiltY;
    this.data[base + 5] = twist;
    this.data[base + 6] = timestampMs;
    this.head = this.head + 1 >= this.capacity ? 0 : this.head + 1;
    if (this.count < this.capacity) this.count++;
  }

  size(): number {
    return this.count;
  }

  isEmpty(): boolean {
    return this.count === 0;
  }

  getCapacity(): number {
    return this.capacity;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }

  /** All buffered points in push order (oldest first); clears the buffer. */
  drain(): BufferedPenPoint[] {
    const out: BufferedPenPoint[] = new Array(this.count);
    let idx = (this.head - this.count + this.capacity) % this.capacity;
    for (let i = 0; i < this.count; i++) {
      const base = idx * BUFFER_STRIDE;
      out[i] = {
        clientX: this.data[base],
        clientY: this.data[base + 1],
        pressure: this.data[base + 2],
        tiltX: this.data[base + 3],
        tiltY: this.data[base + 4],
        twist: this.data[base + 5],
        timestampMs: this.data[base + 6],
      };
      idx = idx + 1 >= this.capacity ? 0 : idx + 1;
    }
    this.clear();
    return out;
  }
}

// ---------------------------------------------------------------------------
// Pen-state interpolation
// ---------------------------------------------------------------------------

/**
 * Linear interpolation between two pen states (pressure/tiltX/tiltY/twist),
 * `t` clamped to [0, 1] (non-finite `t` → 0). Non-finite components degrade
 * to 0 — the replay never emits NaN pen state.
 */
export function interpolatePenState(
  a: PenStateSnapshot,
  b: PenStateSnapshot,
  t: number
): PenStateSnapshot {
  const tt = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
  const lerp = (x: number, y: number): number => {
    const xs = Number.isFinite(x) ? x : 0;
    const ys = Number.isFinite(y) ? y : 0;
    return xs + (ys - xs) * tt;
  };
  return {
    pressure: lerp(a.pressure, b.pressure),
    tiltX: lerp(a.tiltX, b.tiltX),
    tiltY: lerp(a.tiltY, b.tiltY),
    twist: lerp(a.twist, b.twist),
  };
}

/**
 * Spatial blend parameter of `entryPoint` along the `exitPoint → refPoint`
 * segment (projection, clamped to [0, 1]). Degenerate segments (zero length /
 * non-finite) return 0.5 — a mid-state blend is the safe default.
 */
export function computeEntryBlendT(
  exitPoint: WorldPoint,
  entryPoint: WorldPoint,
  refPoint: WorldPoint
): number {
  const dx = refPoint.x - exitPoint.x;
  const dy = refPoint.y - exitPoint.y;
  const lenSq = dx * dx + dy * dy;
  if (!Number.isFinite(lenSq) || lenSq <= 0) return 0.5;
  const ex = entryPoint.x - exitPoint.x;
  const ey = entryPoint.y - exitPoint.y;
  const t = (ex * dx + ey * dy) / lenSq;
  return Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0.5;
}

// ---------------------------------------------------------------------------
// Cross-page handoff sequencing orchestrator
// ---------------------------------------------------------------------------

/** Injected dependencies of {@link runCrossPageStrokeHandoff} (all mocked in tests). */
export interface CrossPageHandoffDeps {
  /** Fixed-capacity buffer receiving pointer points during the handoff window. */
  buffer: StrokePointBuffer;
  /** Pen state at the origin stroke's exit boundary (entry interpolation seed). */
  exitPenState: PenStateSnapshot;
  /** Timestamp of the origin exit sample. */
  exitTimestampMs: number;
  /** World point of the origin exit boundary (clip-commit anchor). */
  exitWorld: WorldPoint;
  /** Client CSS px of the destination entry boundary (camera-invariant). */
  entryClient: WorldPoint;
  /** Destination slot rect (World Space) — replay containment filter. */
  destRect: WorldRect;
  /** The post-handoff world frame (camera + active rect + viewport origin). */
  getWorldFrame: () => HandoffWorldFrame | null;
  /**
   * BUG #17: the PRE-handoff world frame, captured before `beginHandoff`
   * jumps the camera. In `cross` layouts the re-center effect moves the
   * camera between buffering and replay, so buffered client points must be
   * re-projected through the OLD frame first, then mapped onto the NEW
   * active rect (same relative position on the destination page). Optional —
   * when absent, the post-handoff frame is used for both projections
   * (the historical 0-px-freeze behavior).
   */
  getPreHandoffFrame?: () => HandoffWorldFrame | null;
  /**
   * Push the clip-commit batch (in-page prefix + exit phase-2 + phase-3) and
   * resolve `true` when the engine accepted it. MUST complete under the OLD
   * camera (before the handoff re-expresses it).
   */
  pushClipCommit: () => Promise<boolean>;
  /** Begin the slot handoff (0-px pan compensation + page selection). */
  beginHandoff: () => boolean;
  /** Await the engine-side document switch completion. */
  awaitHandoffCompletion: () => Promise<'landed' | 'failed'>;
  /** True when the pen lifted during the handoff window (replay ends with phase 3). */
  isPenUpPending: () => boolean;
  /** True when the stroke was cancelled during the handoff window (replay dropped). */
  isCancelled: () => boolean;
  /** Emit the replay batch (entry phase-1 + kept phase-2 points [+ phase-3]). */
  emitReplay: (points: ReplayPenPoint[]) => void;
}

/** Outcome of a cross-page handoff sequence. */
export type CrossPageHandoffOutcome = 'replayed' | 'aborted' | 'cancelled';

/**
 * The cross-page stroke handoff sequencing — the Phase 3 core invariant
 * chain, with every async dependency injected:
 *
 *   1. CLIP-COMMIT: the origin stroke segment is committed at the origin
 *      page's exit boundary (a valid undoable stroke on the ORIGIN document)
 *      BEFORE the document switch — `pushClipCommit` must resolve under the
 *      old camera so the engine maps the exit samples correctly.
 *   2. HANDOFF: the slot handoff begins (0-px pan compensation + page
 *      selection); the engine-side switch replaces the Document.
 *   3. BUFFER: pointer points arriving during steps 1–2 were pushed into
 *      `buffer` by the pointer handler (never lost, never forwarded raw).
 *   4. REPLAY: buffered points are filtered to the destination slot rect
 *      (gap points are dropped — no stray marks), and the kept points are
 *      re-emitted starting at the destination ENTRY boundary with
 *      interpolated pressure/tilt/twist. When the pen already lifted, the
 *      batch ends with phase 3 (the destination stroke commits there).
 *
 * Returns 'replayed' when the destination stroke was emitted (or nothing was
 * buffered inside the destination), 'aborted' when the sequence could not
 * continue, 'cancelled' when the stroke was cancelled mid-window.
 */
export async function runCrossPageStrokeHandoff(
  deps: CrossPageHandoffDeps
): Promise<CrossPageHandoffOutcome> {
  // 1. Clip-commit the origin stroke segment at the exit boundary.
  let accepted = false;
  try {
    accepted = await deps.pushClipCommit();
  } catch {
    accepted = false;
  }
  if (deps.isCancelled()) {
    deps.buffer.clear();
    return 'cancelled';
  }
  if (!accepted) {
    deps.buffer.clear();
    return 'aborted';
  }

  // 2. Begin the slot handoff (safe now: the engine processed the clip batch
  //    under the old camera).
  let started = false;
  try {
    started = deps.beginHandoff();
  } catch {
    started = false;
  }
  if (!started) {
    deps.buffer.clear();
    return 'aborted';
  }

  // 3. Await the engine-side document switch (openNativeDocumentBytes flow).
  let result: 'landed' | 'failed' = 'failed';
  try {
    result = await deps.awaitHandoffCompletion();
  } catch {
    result = 'failed';
  }
  if (deps.isCancelled()) {
    deps.buffer.clear();
    return 'cancelled';
  }
  if (result !== 'landed') {
    deps.buffer.clear();
    return 'aborted';
  }

  // 4. Replay the buffered points from the destination entry boundary.
  const frame = deps.getWorldFrame();
  if (!frame) {
    deps.buffer.clear();
    return 'aborted';
  }
  // BUG #17: in `cross` layouts the camera is re-centered by the handoff, so
  // buffered client points (captured under the OLD camera) must be
  // re-projected through the PRE-handoff frame first, then mapped onto the
  // NEW active rect at the same relative position. Without the pre-frame the
  // replay would filter/project against a stale destRect and land the stroke
  // on the wrong page region.
  const preFrame = deps.getPreHandoffFrame?.() ?? frame;
  const mapToNewFrame = (client: WorldPoint): WorldPoint => {
    const oldWorld = worldPointFromScreenPoint(
      { x: client.x - preFrame.viewportLeft, y: client.y - preFrame.viewportTop },
      preFrame.camera,
      preFrame.activeRect
    );
    // Preserve the point's relative position on the destination page:
    // same offset from the old dest rect, applied to the new active rect.
    return {
      x: frame.activeRect.x + (oldWorld.x - deps.destRect.x),
      y: frame.activeRect.y + (oldWorld.y - deps.destRect.y),
    };
  };
  const drained = deps.buffer.drain();
  const kept: BufferedPenPoint[] = [];
  const keptWorld: WorldPoint[] = [];
  for (let i = 0; i < drained.length; i++) {
    const p = drained[i];
    const w = mapToNewFrame({ x: p.clientX, y: p.clientY });
    if (isWorldPointInsideRect(w.x, w.y, frame.activeRect)) {
      kept.push(p);
      keptWorld.push(w);
    }
  }
  // The stroke never reached the destination page — nothing to replay (the
  // origin stroke stays committed at the boundary; no destination stroke).
  if (kept.length === 0) return 'replayed';

  const entryWorld = mapToNewFrame({ x: deps.entryClient.x, y: deps.entryClient.y });
  const entryState = interpolatePenState(
    deps.exitPenState,
    kept[0],
    computeEntryBlendT(deps.exitWorld, entryWorld, keptWorld[0])
  );
  // BUG #17: re-express every kept point in the POST-handoff client frame.
  // In `cross` layouts the camera re-centers during the handoff, so the raw
  // buffered client coords would land on the wrong world position; the
  // round-trip world → screen through the new frame re-anchors the stroke.
  // In frozen (non-cross) handoffs this is the identity.
  const toClientFrame = (w: WorldPoint): WorldPoint => {
    const s = screenPointFromWorldPoint(w, frame.camera, frame.activeRect);
    return { x: s.x + frame.viewportLeft, y: s.y + frame.viewportTop };
  };
  const entryClientNew = toClientFrame(entryWorld);
  const points: ReplayPenPoint[] = [
    {
      clientX: entryClientNew.x,
      clientY: entryClientNew.y,
      pressure: entryState.pressure,
      tiltX: entryState.tiltX,
      tiltY: entryState.tiltY,
      twist: entryState.twist,
      timestampMs: kept[0].timestampMs,
      phase: 1,
    },
  ];
  for (let i = 0; i < kept.length; i++) {
    const clientNew = toClientFrame(keptWorld[i]);
    points.push({ ...kept[i], clientX: clientNew.x, clientY: clientNew.y, phase: 2 });
  }
  if (deps.isPenUpPending()) {
    const lastIdx = kept.length - 1;
    const lastClientNew = toClientFrame(keptWorld[lastIdx]);
    points.push({
      clientX: lastClientNew.x,
      clientY: lastClientNew.y,
      pressure: kept[lastIdx].pressure,
      tiltX: kept[lastIdx].tiltX,
      tiltY: kept[lastIdx].tiltY,
      twist: kept[lastIdx].twist,
      timestampMs: kept[lastIdx].timestampMs,
      phase: 3,
    });
  }
  deps.emitReplay(points);
  return 'replayed';
}

// ---------------------------------------------------------------------------
// Module-level stroke-handoff seam (plain state — no React/engine imports)
// ---------------------------------------------------------------------------

/**
 * The continuous-scroll hook's handoff seam, consumed by the canvas pointer
 * handlers. The pointer handler cannot receive props through the AppShell →
 * CanvasArea chain without touching unowned files, so the hook REGISTERS this
 * context while Continuous Scroll is enabled and the pointer handlers read it
 * per pen batch. Single-page mode never registers → the hot path
 * short-circuits on a single null check (zero overhead).
 */
export interface NotebookStrokeHandoffContext {
  /** Current slot layout (all slots), or null when inactive. */
  getLayout: () => NotebookWorldLayout | null;
  /** Current active page rect (slot-anchored after a slot handoff), or null. */
  getActiveRect: () => PageWorldRect | null;
  /** Current camera state, or null when unavailable. */
  getCamera: () => HandoffWorldCamera | null;
  /** Begin a slot-anchored handoff (0-px frozen viewport); true when started. */
  beginHandoffToSlot: (slot: LayoutSlot | null | undefined) => boolean;
  /** Await the engine-side document switch completion signal. */
  awaitHandoffCompletion: () => Promise<'landed' | 'failed'>;
}

let strokeHandoffContext: NotebookStrokeHandoffContext | null = null;

/** Register (or clear) the stroke-handoff context. Hook-owned lifecycle. */
export function setNotebookStrokeHandoffContext(ctx: NotebookStrokeHandoffContext | null): void {
  strokeHandoffContext = ctx;
}

/** The registered stroke-handoff context (null in single-page mode). */
export function getNotebookStrokeHandoffContext(): NotebookStrokeHandoffContext | null {
  return strokeHandoffContext;
}