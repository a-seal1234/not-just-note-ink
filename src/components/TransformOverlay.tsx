import React, { useRef, useEffect, useMemo, useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CanvasDimensions,
  TransformSession,
  Point2D,
  TransformMode,
  PuppetPin,
  CagePoint,
} from '../types/editor';
import {
  FlipHorizontal,
  FlipVertical,
  RotateCcw,
  RotateCw,
  Undo2,
  Trash2,
  ArrowUp,
  ArrowDown,
  Check,
  X,
  GripVertical,
  Maximize2,
  Minimize2,
} from 'lucide-react';
import {
  dispatchActionToast,
  isCpuCompatibilityModeError,
  nativeTransformSwitchMode,
  nativeTransformUpdate,
  type NativeTransformUpdatePayload,
} from '../utils/nativeEngineBridge';
import { nativeTransformSnapshotToSession } from '../hooks/drawing/useSelectionTools';
import { ROTATE_CURSOR_CSS } from '../hooks/useCanvasNavigation';
import { resolvePointerModifierAction } from '../utils/shortcutManager';
import { useUiStore } from '../stores';
import { useI18n } from '../i18n';
import { meshWarpNeedsGpuMessage } from '../utils/nativeGpuApi';

export interface TransformOverlayProps {
  session: TransformSession;
  dimensions?: CanvasDimensions;
  zoom: number;
  rotation: number;
  flipX?: boolean;
  flipY?: boolean;
  isSpaceDown?: boolean;
  isNavigationActive?: boolean;
  onUpdateSession: (updater: (prev: TransformSession) => TransformSession) => void;
  onApply: () => void;
  onCancel: () => void;
}

type AffineHandleKey = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

const AFFINE_HANDLE_NORMALS: Record<AffineHandleKey, [number, number]> = {
  nw: [-1, -1],
  n: [0, -1],
  ne: [1, -1],
  e: [1, 0],
  se: [1, 1],
  s: [0, 1],
  sw: [-1, 1],
  w: [-1, 0],
};

/** In the order of the corners of the transform quad. */
const AFFINE_CORNERS: readonly AffineHandleKey[] = ['nw', 'ne', 'se', 'sw'];

export function normalizeAngleDeg(deg: number): number {
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a <= -180) a += 360;
  if (Math.abs(a) < 1e-6) a = 0;
  return a;
}

export function shortestAngleDeltaRad(curAngle: number, startAngle: number): number {
  let d = curAngle - startAngle;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

export function getCentroid(pts: readonly Point2D[]): Point2D {
  if (pts.length === 0) return { x: 0, y: 0 };
  let sx = 0;
  let sy = 0;
  for (const p of pts) {
    sx += p.x;
    sy += p.y;
  }
  return { x: sx / pts.length, y: sy / pts.length };
}

export function rotatePointAround(pt: Point2D, pivot: Point2D, rad: number): Point2D {
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = pt.x - pivot.x;
  const dy = pt.y - pivot.y;
  return {
    x: pivot.x + dx * cos - dy * sin,
    y: pivot.y + dx * sin + dy * cos,
  };
}

export function computeOutwardStem(
  edgeA: Point2D,
  edgeB: Point2D,
  center: Point2D,
  stemLen: number
): { mid: Point2D; tip: Point2D } {
  const mid: Point2D = { x: (edgeA.x + edgeB.x) * 0.5, y: (edgeA.y + edgeB.y) * 0.5 };
  const ex = edgeB.x - edgeA.x;
  const ey = edgeB.y - edgeA.y;
  const len = Math.hypot(ex, ey);
  let nx = 0;
  let ny = -1;
  if (len > 1e-4) {
    nx = ey / len;
    ny = -ex / len;
    if ((mid.x - center.x) * nx + (mid.y - center.y) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }
  }
  return {
    mid,
    tip: { x: mid.x + nx * stemLen, y: mid.y + ny * stemLen },
  };
}

export function getMeshBoundaryPolygon(meshPoints: Point2D[][]): Point2D[] {
  const rows = meshPoints.length;
  if (rows < 2) return [];
  const cols = meshPoints[0]?.length ?? 0;
  if (cols < 2) return [];
  const poly: Point2D[] = [];
  for (let c = 0; c < cols; c++) poly.push(meshPoints[0][c]);
  for (let r = 1; r < rows; r++) poly.push(meshPoints[r][cols - 1]);
  for (let c = cols - 2; c >= 0; c--) poly.push(meshPoints[rows - 1][c]);
  for (let r = rows - 2; r >= 1; r--) poly.push(meshPoints[r][0]);
  return poly;
}

export function getTransformHandleCursor(
  handle: AffineHandleKey,
  sessionRotDeg: number,
  canvasRotDeg: number,
  flipX: boolean,
  flipY: boolean
): string {
  const [nx, ny] = AFFINE_HANDLE_NORMALS[handle];
  const sRad = (sessionRotDeg * Math.PI) / 180;
  const sCos = Math.cos(sRad);
  const sSin = Math.sin(sRad);
  const dx = nx * sCos - ny * sSin;
  const dy = nx * sSin + ny * sCos;

  const fx = flipX ? -dx : dx;
  const fy = flipY ? -dy : dy;
  const cRad = (canvasRotDeg * Math.PI) / 180;
  const cCos = Math.cos(cRad);
  const cSin = Math.sin(cRad);
  const sx = fx * cCos - fy * cSin;
  const sy = fx * cSin + fy * cCos;

  let deg = (Math.atan2(sy, sx) * 180) / Math.PI;
  deg = ((deg % 180) + 180) % 180;
  if (deg < 22.5 || deg >= 157.5) return 'ew-resize';
  if (deg < 67.5) return 'nwse-resize';
  if (deg < 112.5) return 'ns-resize';
  return 'nesw-resize';
}

function isTransformNavPointerDown(e: React.PointerEvent, isSpaceDown: boolean): boolean {
  if (e.button !== 0 || isSpaceDown) return true;
  const modSettings = useUiStore.getState().appSettings.modifierKeys;
  const resolved = resolvePointerModifierAction(
    {
      button: e.button,
      pointerType: e.pointerType,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      isSpaceDown,
    },
    modSettings
  );
  return (
    resolved?.action === 'pan' ||
    resolved?.action === 'rotate' ||
    resolved?.action === 'zoom-drag'
  );
}

export function computeFitToCanvasAffine(
  source: { width: number; height: number },
  dimensions: { width: number; height: number }
): { x: number; y: number; width: number; height: number } {
  const srcW = Math.max(1, source.width);
  const srcH = Math.max(1, source.height);
  const docW = Math.max(1, dimensions.width);
  const docH = Math.max(1, dimensions.height);
  const scale = Math.min(docW / srcW, docH / srcH);
  const width = Math.max(1, srcW * scale);
  const height = Math.max(1, srcH * scale);
  return {
    x: (docW - width) * 0.5,
    y: (docH - height) * 0.5,
    width,
    height,
  };
}

export function computeFillCanvasAffine(
  source: { width: number; height: number },
  dimensions: { width: number; height: number }
): { x: number; y: number; width: number; height: number } {
  const srcW = Math.max(1, source.width);
  const srcH = Math.max(1, source.height);
  const docW = Math.max(1, dimensions.width);
  const docH = Math.max(1, dimensions.height);
  const scale = Math.max(docW / srcW, docH / srcH);
  const width = Math.max(1, srcW * scale);
  const height = Math.max(1, srcH * scale);
  return {
    x: (docW - width) * 0.5,
    y: (docH - height) * 0.5,
    width,
    height,
  };
}

function computeAffineQuad(s: TransformSession): [Point2D, Point2D, Point2D, Point2D] {
  const cx = s.x + s.width * 0.5;
  const cy = s.y + s.height * 0.5;
  const hw = s.width * 0.5;
  const hh = s.height * 0.5;
  const rad = (s.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rot = (lx: number, ly: number): Point2D => ({
    x: cx + lx * cos - ly * sin,
    y: cy + lx * sin + ly * cos,
  });
  return [rot(-hw, -hh), rot(hw, -hh), rot(hw, hh), rot(-hw, hh)];
}

/** Corners of the Free Transform box in the order of the picture's own corners, also when flipped. */
export function affineToPerspectiveQuad(s: TransformSession): [Point2D, Point2D, Point2D, Point2D] {
  const [nw, ne, se, sw] = computeAffineQuad(s);
  const [a, b, c, d] = s.flipH ? [ne, nw, sw, se] : [nw, ne, se, sw];
  return s.flipV ? [d, c, b, a] : [a, b, c, d];
}

function buildUpdatePayload(s: TransformSession): NativeTransformUpdatePayload {
  const mode = s.mode || 'affine';
  if (mode === 'perspective' && s.perspectiveQuad) {
    return { mode: 'perspective', corners: s.perspectiveQuad };
  }
  if (mode === 'mesh' && s.meshPoints && s.meshPoints.length >= 2) {
    const vRows = s.meshPoints.length;
    const vCols = s.meshPoints[0]?.length ?? 0;
    const flat: Point2D[] = [];
    for (let r = 0; r < vRows; r++) {
      for (let c = 0; c < vCols; c++) {
        flat.push(s.meshPoints[r][c]);
      }
    }
    return {
      mode: 'mesh',
      mesh: {
        cols: Math.max(1, vCols - 1),
        rows: Math.max(1, vRows - 1),
        points: flat,
      },
    };
  }
  if (mode === 'puppet' && s.puppet) {
    return {
      mode: 'puppet',
      puppetPins: s.puppet.pins.map((p) => ({
        id: p.id,
        restX: p.restX,
        restY: p.restY,
        x: p.x,
        y: p.y,
        rotation: p.rotation ?? 0,
        depth: p.depth ?? 0,
      })),
    };
  }
  if (mode === 'cage' && s.cage) {
    return {
      mode: 'cage',
      cage: {
        restPoints: s.cage.points.map((p) => ({ x: p.restX, y: p.restY })),
        points: s.cage.points.map((p) => ({ x: p.x, y: p.y })),
        closed: s.cage.phase === 'deform' || Boolean(s.cage.closed),
      },
    };
  }

  return {
    mode: 'affine',
    affine: {
      x: s.x,
      y: s.y,
      width: Math.max(1, s.width),
      height: Math.max(1, s.height),
      rotation: (s.rotation * Math.PI) / 180,
      skewX: 0,
      skewY: 0,
      flipX: Boolean(s.flipH),
      flipY: Boolean(s.flipV),
    },
  };
}

/**
 * Pure Lightweight SVG Handle & Gizmo Transform Overlay (Phase 6 Native DX12 GPU Transform).
 *
 * Holds ZERO `<canvas>` elements and runs ZERO JS pixel resampling. Every drag updates
 * control-point coordinates in Rust's `GpuTransformEngine` (`nativeTransformUpdate`) for
 * real-time 120+ FPS GPU mesh warp across all 5 modes (`affine`, `perspective`, `mesh`,
 * `puppet`, `cage`), with Lanczos-3 / lossless 90° tile bake on Apply.
 *
 * The mode & action toolbar is portaled to viewport bottom-center (with optional drag-reposition
 * grip and automatic pointer-passthrough while dragging) so it never covers the bounding box,
 * artwork, or rotation handle.
 */
export const TransformOverlay: React.FC<TransformOverlayProps> = ({
  session,
  dimensions,
  zoom,
  rotation: canvasRotation,
  flipX = false,
  flipY = false,
  isSpaceDown = false,
  isNavigationActive = false,
  onUpdateSession,
  onApply,
  onCancel,
}) => {
  const { t } = useI18n();
  const docOriginRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const toolbarDragCleanupRef = useRef<(() => void) | null>(null);
  const pinIdCounterRef = useRef(1);
  const cageIdCounterRef = useRef(100);
  const syncInFlightRef = useRef<boolean>(false);
  const pendingPayloadRef = useRef<NativeTransformUpdatePayload | null>(null);
  const sessionRef = useRef<TransformSession>(session);
  sessionRef.current = session;

  const [isInteracting, setIsInteracting] = useState(false);
  const [liveRotateDeg, setLiveRotateDeg] = useState<number | null>(null);
  const [toolbarPos, setToolbarPos] = useState<{ x: number; y: number } | null>(null);
  const [attentionPulse, setAttentionPulse] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let timer: number | null = null;
    const handleAttention = () => {
      setAttentionPulse(true);
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => setAttentionPulse(false), 650);
    };
    window.addEventListener('ink:transform-attention', handleAttention);
    return () => {
      window.removeEventListener('ink:transform-attention', handleAttention);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  const navBlocked = isSpaceDown || isNavigationActive;

  const flushGpuTransformUpdate = useCallback((payload: NativeTransformUpdatePayload) => {
    if (syncInFlightRef.current) {
      pendingPayloadRef.current = payload;
      return;
    }
    syncInFlightRef.current = true;
    void nativeTransformUpdate(payload)
      .catch((err) => {
        console.warn('[TransformOverlay] nativeTransformUpdate failed:', err);
      })
      .finally(() => {
        syncInFlightRef.current = false;
        const queued = pendingPayloadRef.current;
        if (queued) {
          pendingPayloadRef.current = null;
          flushGpuTransformUpdate(queued);
        }
      });
  }, []);

  const updateAndSync = useCallback(
    (updater: (prev: TransformSession) => TransformSession) => {
      const next = updater(sessionRef.current);
      sessionRef.current = next;
      onUpdateSession(() => next);
      flushGpuTransformUpdate(buildUpdatePayload(next));
    },
    [onUpdateSession, flushGpuTransformUpdate]
  );

  useEffect(() => {
    return () => {
      if (activeDragCleanupRef.current) {
        activeDragCleanupRef.current();
      }
      if (toolbarDragCleanupRef.current) {
        toolbarDragCleanupRef.current();
      }
    };
  }, []);

  // Keyboard shortcuts: Enter = Close cage (if defining) or Apply, Escape = Cancel, Delete/Backspace = delete selected pin/point
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (ev.key === 'Enter') {
        ev.preventDefault();
        const cur = sessionRef.current;
        if (
          cur.mode === 'cage' &&
          cur.cage &&
          cur.cage.phase !== 'deform' &&
          !cur.cage.closed &&
          cur.cage.points.length >= 3
        ) {
          updateAndSync((prev) =>
            prev.cage
              ? { ...prev, cage: { ...prev.cage, phase: 'deform', closed: true } }
              : prev
          );
          return;
        }
        onApply();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        onCancel();
      } else if (ev.key === 'Delete' || ev.key === 'Backspace') {
        const cur = sessionRef.current;
        if (cur.mode === 'puppet' && cur.puppet?.selectedPinId) {
          ev.preventDefault();
          const delId = cur.puppet.selectedPinId;
          updateAndSync((prev) => {
            if (!prev.puppet) return prev;
            const remaining = prev.puppet.pins.filter((p) => p.id !== delId);
            return {
              ...prev,
              puppet: {
                ...prev.puppet,
                pins: remaining,
                selectedPinId: remaining[0]?.id ?? null,
              },
            };
          });
        } else if (cur.mode === 'cage' && cur.cage?.selectedPointId) {
          ev.preventDefault();
          const delId = cur.cage.selectedPointId;
          updateAndSync((prev) => {
            if (!prev.cage) return prev;
            const isClosed = prev.cage.phase === 'deform' || Boolean(prev.cage.closed);
            if (isClosed && prev.cage.points.length <= 3) return prev;
            const remaining = prev.cage.points.filter((pt) => pt.id !== delId);
            return {
              ...prev,
              cage: {
                ...prev.cage,
                points: remaining,
                selectedPointId: null,
              },
            };
          });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onApply, onCancel, updateAndSync]);

  const invZoom = 1 / Math.max(0.05, zoom || 1);
  const mode: TransformMode = session.mode || 'affine';

  const screenDeltaToDoc = useCallback(
    (dxScreen: number, dyScreen: number): Point2D => {
      const rad = -(canvasRotation * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rx = (dxScreen * cos - dyScreen * sin) / Math.max(0.05, zoom);
      const ry = (dxScreen * sin + dyScreen * cos) / Math.max(0.05, zoom);
      return { x: flipX ? -rx : rx, y: flipY ? -ry : ry };
    },
    [canvasRotation, zoom, flipX, flipY]
  );

  const clientToDoc = useCallback(
    (clientX: number, clientY: number): Point2D => {
      const el = docOriginRef.current;
      if (!el) return { x: 0, y: 0 };
      const rect = el.getBoundingClientRect();
      return screenDeltaToDoc(clientX - rect.left, clientY - rect.top);
    },
    [screenDeltaToDoc]
  );

  const startPointerDrag = useCallback(
    (
      e: React.PointerEvent,
      onMove: (dxDoc: number, dyDoc: number, ev: PointerEvent) => void,
      onEnd?: () => void
    ) => {
      if (navBlocked || isTransformNavPointerDown(e, isSpaceDown)) return;
      e.preventDefault();
      e.stopPropagation();
      if (activeDragCleanupRef.current) activeDragCleanupRef.current();
      const startX = e.clientX;
      const startY = e.clientY;
      setIsInteracting(true);
      const handleMove = (ev: PointerEvent) => {
        const d = screenDeltaToDoc(ev.clientX - startX, ev.clientY - startY);
        onMove(d.x, d.y, ev);
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', handleUp);
        window.removeEventListener('pointercancel', handleUp);
        activeDragCleanupRef.current = null;
        setIsInteracting(false);
        setLiveRotateDeg(null);
        onEnd?.();
      };
      const handleUp = () => cleanup();
      activeDragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp);
      window.addEventListener('pointercancel', handleUp);
    },
    [navBlocked, isSpaceDown, screenDeltaToDoc]
  );

  const handleSwitchMode = useCallback(
    (nextMode: TransformMode) => {
      if (nextMode === session.mode) return;
      void nativeTransformSwitchMode(nextMode)
        .then((snap) => {
          if (!snap) return;
          onUpdateSession((prev) =>
            nativeTransformSnapshotToSession(snap, prev.layerId, Boolean(prev.isSelection))
          );
        })
        .catch((err) => {
          if (isCpuCompatibilityModeError(err)) {
            dispatchActionToast(
              meshWarpNeedsGpuMessage(),
              'tool'
            );
          }
        });
    },
    [session.mode, onUpdateSession, t]
  );

  const handleFlip = useCallback(
    (axis: 'h' | 'v') => {
      updateAndSync((prev) => {
        const m = prev.mode || 'affine';
        if (m === 'perspective' && prev.perspectiveQuad) {
          const c = getCentroid(prev.perspectiveQuad);
          const nextQuad = prev.perspectiveQuad.map((p) => ({
            x: axis === 'h' ? 2 * c.x - p.x : p.x,
            y: axis === 'v' ? 2 * c.y - p.y : p.y,
          })) as [Point2D, Point2D, Point2D, Point2D];
          return { ...prev, perspectiveQuad: nextQuad };
        }
        if (m === 'mesh' && prev.meshPoints && prev.meshPoints.length > 0) {
          const c = getCentroid(prev.meshPoints.flat());
          const nextMesh = prev.meshPoints.map((row) =>
            row.map((p) => ({
              x: axis === 'h' ? 2 * c.x - p.x : p.x,
              y: axis === 'v' ? 2 * c.y - p.y : p.y,
            }))
          );
          return { ...prev, meshPoints: nextMesh };
        }
        if (
          m === 'cage' &&
          prev.cage &&
          (prev.cage.phase === 'deform' || Boolean(prev.cage.closed)) &&
          prev.cage.points.length >= 3
        ) {
          const c = getCentroid(prev.cage.points);
          return {
            ...prev,
            cage: {
              ...prev.cage,
              points: prev.cage.points.map((p) => ({
                ...p,
                x: axis === 'h' ? 2 * c.x - p.x : p.x,
                y: axis === 'v' ? 2 * c.y - p.y : p.y,
              })),
            },
          };
        }
        return {
          ...prev,
          flipH: axis === 'h' ? !prev.flipH : prev.flipH,
          flipV: axis === 'v' ? !prev.flipV : prev.flipV,
        };
      });
    },
    [updateAndSync]
  );

  const handleRotateBy = useCallback(
    (deltaDeg: number) => {
      const deltaRad = (deltaDeg * Math.PI) / 180;
      updateAndSync((prev) => {
        const m = prev.mode || 'affine';
        if (m === 'perspective' && prev.perspectiveQuad) {
          const c = getCentroid(prev.perspectiveQuad);
          const nextQuad = prev.perspectiveQuad.map((p) =>
            rotatePointAround(p, c, deltaRad)
          ) as [Point2D, Point2D, Point2D, Point2D];
          return { ...prev, perspectiveQuad: nextQuad };
        }
        if (m === 'mesh' && prev.meshPoints && prev.meshPoints.length > 0) {
          const c = getCentroid(prev.meshPoints.flat());
          const nextMesh = prev.meshPoints.map((row) =>
            row.map((p) => rotatePointAround(p, c, deltaRad))
          );
          return { ...prev, meshPoints: nextMesh };
        }
        if (
          m === 'cage' &&
          prev.cage &&
          (prev.cage.phase === 'deform' || Boolean(prev.cage.closed)) &&
          prev.cage.points.length >= 3
        ) {
          const c = getCentroid(prev.cage.points);
          return {
            ...prev,
            cage: {
              ...prev.cage,
              points: prev.cage.points.map((p) => {
                const rp = rotatePointAround(p, c, deltaRad);
                return { ...p, x: rp.x, y: rp.y };
              }),
            },
          };
        }
        if (m === 'puppet') {
          const curPuppet = prev.puppet ?? {
            pins: [],
            selectedPinId: null,
            rigidity: 'normal' as const,
            density: 'normal' as const,
            expansion: 6,
            showMesh: true,
          };
          if (curPuppet.pins.length === 0) {
            const cx = prev.bounds.x + prev.bounds.width * 0.5;
            const cy = prev.bounds.y + prev.bounds.height * 0.5;
            const id = `pin-${pinIdCounterRef.current++}`;
            return {
              ...prev,
              puppet: {
                ...curPuppet,
                pins: [{ id, restX: cx, restY: cy, x: cx, y: cy, rotation: deltaRad, depth: 0 }],
                selectedPinId: id,
              },
            };
          }
          const c = getCentroid(curPuppet.pins);
          return {
            ...prev,
            puppet: {
              ...curPuppet,
              pins: curPuppet.pins.map((p) => {
                const rp = rotatePointAround(p, c, deltaRad);
                return { ...p, x: rp.x, y: rp.y, rotation: (p.rotation ?? 0) + deltaRad };
              }),
            },
          };
        }
        return {
          ...prev,
          rotation: normalizeAngleDeg(prev.rotation + deltaDeg),
        };
      });
    },
    [updateAndSync]
  );

  const handleFitToCanvas = useCallback(() => {
    if (!dimensions) return;
    updateAndSync((prev) => {
      const fitted = computeFitToCanvasAffine(prev.bounds, dimensions);
      return {
        ...prev,
        ...fitted,
        rotation: 0,
      };
    });
  }, [dimensions, updateAndSync]);

  const handleFillCanvas = useCallback(() => {
    if (!dimensions) return;
    updateAndSync((prev) => {
      const filled = computeFillCanvasAffine(prev.bounds, dimensions);
      return {
        ...prev,
        ...filled,
        rotation: 0,
      };
    });
  }, [dimensions, updateAndSync]);

  const handleReset = useCallback(() => {
    updateAndSync((prev) => {
      const b = prev.bounds;
      const quad: [Point2D, Point2D, Point2D, Point2D] = [
        { x: b.x, y: b.y },
        { x: b.x + b.width, y: b.y },
        { x: b.x + b.width, y: b.y + b.height },
        { x: b.x, y: b.y + b.height },
      ];
      const cols = prev.meshCols || 4;
      const rows = prev.meshRows || 4;
      const meshPoints: Point2D[][] = [];
      for (let r = 0; r < rows; r++) {
        const row: Point2D[] = [];
        for (let c = 0; c < cols; c++) {
          row.push({
            x: b.x + (c / Math.max(1, cols - 1)) * b.width,
            y: b.y + (r / Math.max(1, rows - 1)) * b.height,
          });
        }
        meshPoints.push(row);
      }
      return {
        ...prev,
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
        rotation: 0,
        flipH: false,
        flipV: false,
        perspectiveQuad: quad,
        meshPoints,
        puppet: prev.puppet ? { ...prev.puppet, pins: [], selectedPinId: null } : prev.puppet,
        cage: prev.cage
          ? {
              ...prev.cage,
              points: prev.cage.points.map((p) => ({ ...p, x: p.restX, y: p.restY })),
            }
          : prev.cage,
      };
    });
  }, [updateAndSync]);

  const affineQuad = useMemo(() => computeAffineQuad(session), [session]);
  const quad = session.perspectiveQuad ?? affineQuad;
  const meshPoints = session.meshPoints ?? [];
  const meshBoundaryPoly = useMemo(() => getMeshBoundaryPolygon(meshPoints), [meshPoints]);
  const puppetPins = session.puppet?.pins ?? [];
  const cagePoints = session.cage?.points ?? [];
  const cageClosed = session.cage?.phase === 'deform' || Boolean(session.cage?.closed);

  const handleSize = 10 * invZoom;
  const handleHitSize = 18 * invZoom;

  // --- Mode-specific pointer handlers ---
  const handleBodyMove = (e: React.PointerEvent) => {
    const startX = session.x;
    const startY = session.y;
    startPointerDrag(e, (dx, dy) => {
      updateAndSync((prev) => ({ ...prev, x: startX + dx, y: startY + dy }));
    });
  };

  const handleAffineResize = (e: React.PointerEvent, handle: AffineHandleKey) => {
    const s0 = {
      x: session.x,
      y: session.y,
      w: session.width,
      h: session.height,
      cx: session.x + session.width * 0.5,
      cy: session.y + session.height * 0.5,
    };
    const rad = (session.rotation * Math.PI) / 180;
    const cosInv = Math.cos(-rad);
    const sinInv = Math.sin(-rad);
    const cosFwd = Math.cos(rad);
    const sinFwd = Math.sin(rad);

    startPointerDrag(e, (dxDoc, dyDoc, ev) => {
      const lx = dxDoc * cosInv - dyDoc * sinInv;
      const ly = dxDoc * sinInv + dyDoc * cosInv;
      let nw = s0.w;
      let nh = s0.h;
      if (handle.includes('e')) nw = Math.max(4, s0.w + lx);
      if (handle.includes('w')) nw = Math.max(4, s0.w - lx);
      if (handle.includes('s')) nh = Math.max(4, s0.h + ly);
      if (handle.includes('n')) nh = Math.max(4, s0.h - ly);

      if (ev.shiftKey && s0.w > 0 && s0.h > 0) {
        const aspect = s0.w / s0.h;
        if (Math.abs(nw - s0.w) >= Math.abs(nh - s0.h)) {
          nh = Math.max(4, nw / aspect);
        } else {
          nw = Math.max(4, nh * aspect);
        }
      }

      // Shift center along the rotated local axes so the opposite edge/corner stays pinned
      const dCxLocal = handle.includes('e')
        ? (nw - s0.w) * 0.5
        : handle.includes('w')
          ? -(nw - s0.w) * 0.5
          : 0;
      const dCyLocal = handle.includes('s')
        ? (nh - s0.h) * 0.5
        : handle.includes('n')
          ? -(nh - s0.h) * 0.5
          : 0;
      const newCx = s0.cx + dCxLocal * cosFwd - dCyLocal * sinFwd;
      const newCy = s0.cy + dCxLocal * sinFwd + dCyLocal * cosFwd;

      updateAndSync((prev) => ({
        ...prev,
        x: newCx - nw * 0.5,
        y: newCy - nh * 0.5,
        width: nw,
        height: nh,
      }));
    });
  };

  /** Ctrl+drag: moves one corner on its own, which turns the box into a perspective quad. */
  const handleAffineDistort = (e: React.PointerEvent, corner: number) => {
    const baseQuad = affineToPerspectiveQuad(session);
    const base = computeAffineQuad(session)[corner];
    const index = baseQuad.findIndex((p) => p.x === base.x && p.y === base.y);
    startPointerDrag(e, (dx, dy) => {
      updateAndSync((prev) => ({
        ...prev,
        mode: 'perspective',
        perspectiveQuad: baseQuad.map((p, i) =>
          i === index ? { x: p.x + dx, y: p.y + dy } : p
        ) as [Point2D, Point2D, Point2D, Point2D],
      }));
    });
  };

  const handleAffineRotate = (e: React.PointerEvent) => {
    const cx = session.x + session.width * 0.5;
    const cy = session.y + session.height * 0.5;
    const startPt = clientToDoc(e.clientX, e.clientY);
    const startAngle = Math.atan2(startPt.y - cy, startPt.x - cx);
    const baseRot = session.rotation;
    startPointerDrag(e, (_dx, _dy, ev) => {
      const curPt = clientToDoc(ev.clientX, ev.clientY);
      const curAngle = Math.atan2(curPt.y - cy, curPt.x - cx);
      let deg = baseRot + (shortestAngleDeltaRad(curAngle, startAngle) * 180) / Math.PI;
      if (ev.shiftKey) deg = Math.round(deg / 15) * 15;
      deg = normalizeAngleDeg(deg);
      setLiveRotateDeg(deg);
      updateAndSync((prev) => ({ ...prev, rotation: deg }));
    });
  };

  const handlePerspectiveMove = (e: React.PointerEvent) => {
    const baseQuad = quad.map((p) => ({ ...p })) as [Point2D, Point2D, Point2D, Point2D];
    startPointerDrag(e, (dx, dy) => {
      updateAndSync((prev) => ({
        ...prev,
        perspectiveQuad: baseQuad.map((p) => ({ x: p.x + dx, y: p.y + dy })) as [
          Point2D,
          Point2D,
          Point2D,
          Point2D,
        ],
      }));
    });
  };

  const handlePerspectiveRotate = (e: React.PointerEvent) => {
    const baseQuad = quad.map((p) => ({ ...p })) as [Point2D, Point2D, Point2D, Point2D];
    const center = getCentroid(baseQuad);
    const startPt = clientToDoc(e.clientX, e.clientY);
    const startAngle = Math.atan2(startPt.y - center.y, startPt.x - center.x);
    startPointerDrag(e, (_dx, _dy, ev) => {
      const curPt = clientToDoc(ev.clientX, ev.clientY);
      const curAngle = Math.atan2(curPt.y - center.y, curPt.x - center.x);
      let deltaDeg = (shortestAngleDeltaRad(curAngle, startAngle) * 180) / Math.PI;
      if (ev.shiftKey) deltaDeg = Math.round(deltaDeg / 15) * 15;
      const rad = (deltaDeg * Math.PI) / 180;
      setLiveRotateDeg(normalizeAngleDeg(deltaDeg));
      updateAndSync((prev) => ({
        ...prev,
        perspectiveQuad: baseQuad.map((p) => rotatePointAround(p, center, rad)) as [
          Point2D,
          Point2D,
          Point2D,
          Point2D,
        ],
      }));
    });
  };

  const handleMeshMove = (e: React.PointerEvent) => {
    const baseMesh = meshPoints.map((row) => row.map((p) => ({ ...p })));
    startPointerDrag(e, (dx, dy) => {
      updateAndSync((prev) => ({
        ...prev,
        meshPoints: baseMesh.map((row) => row.map((p) => ({ x: p.x + dx, y: p.y + dy }))),
      }));
    });
  };

  const handleMeshRotate = (e: React.PointerEvent) => {
    const baseMesh = meshPoints.map((row) => row.map((p) => ({ ...p })));
    const center = getCentroid(baseMesh.flat());
    const startPt = clientToDoc(e.clientX, e.clientY);
    const startAngle = Math.atan2(startPt.y - center.y, startPt.x - center.x);
    startPointerDrag(e, (_dx, _dy, ev) => {
      const curPt = clientToDoc(ev.clientX, ev.clientY);
      const curAngle = Math.atan2(curPt.y - center.y, curPt.x - center.x);
      let deltaDeg = (shortestAngleDeltaRad(curAngle, startAngle) * 180) / Math.PI;
      if (ev.shiftKey) deltaDeg = Math.round(deltaDeg / 15) * 15;
      const rad = (deltaDeg * Math.PI) / 180;
      setLiveRotateDeg(normalizeAngleDeg(deltaDeg));
      updateAndSync((prev) => ({
        ...prev,
        meshPoints: baseMesh.map((row) => row.map((p) => rotatePointAround(p, center, rad))),
      }));
    });
  };

  const handleCageMove = (e: React.PointerEvent) => {
    const basePoints = cagePoints.map((p) => ({ ...p }));
    startPointerDrag(e, (dx, dy) => {
      updateAndSync((prev) =>
        prev.cage
          ? {
              ...prev,
              cage: {
                ...prev.cage,
                points: basePoints.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy })),
              },
            }
          : prev
      );
    });
  };

  const handleCageRotate = (e: React.PointerEvent) => {
    const basePoints = cagePoints.map((p) => ({ ...p }));
    const center = getCentroid(basePoints);
    const startPt = clientToDoc(e.clientX, e.clientY);
    const startAngle = Math.atan2(startPt.y - center.y, startPt.x - center.x);
    startPointerDrag(e, (_dx, _dy, ev) => {
      const curPt = clientToDoc(ev.clientX, ev.clientY);
      const curAngle = Math.atan2(curPt.y - center.y, curPt.x - center.x);
      let deltaDeg = (shortestAngleDeltaRad(curAngle, startAngle) * 180) / Math.PI;
      if (ev.shiftKey) deltaDeg = Math.round(deltaDeg / 15) * 15;
      const rad = (deltaDeg * Math.PI) / 180;
      setLiveRotateDeg(normalizeAngleDeg(deltaDeg));
      updateAndSync((prev) =>
        prev.cage
          ? {
              ...prev,
              cage: {
                ...prev.cage,
                points: basePoints.map((p) => {
                  const rp = rotatePointAround(p, center, rad);
                  return { ...p, x: rp.x, y: rp.y };
                }),
              },
            }
          : prev
      );
    });
  };

  const handlePuppetSurfaceClick = (e: React.PointerEvent) => {
    if (mode !== 'puppet' || navBlocked || isTransformNavPointerDown(e, isSpaceDown)) return;
    e.stopPropagation();
    const pt = clientToDoc(e.clientX, e.clientY);
    const id = `pin-${pinIdCounterRef.current++}`;
    const newPin: PuppetPin = {
      id,
      restX: pt.x,
      restY: pt.y,
      x: pt.x,
      y: pt.y,
      rotation: 0,
      depth: 0,
    };
    updateAndSync((prev) => ({
      ...prev,
      puppet: {
        ...(prev.puppet ?? {
          pins: [],
          selectedPinId: null,
          rigidity: 'normal',
          density: 'normal',
          expansion: 6,
          showMesh: true,
        }),
        pins: [...(prev.puppet?.pins ?? []), newPin],
        selectedPinId: id,
      },
    }));
  };

  const handleCageSurfaceClick = (e: React.PointerEvent) => {
    if (mode !== 'cage' || cageClosed || navBlocked || isTransformNavPointerDown(e, isSpaceDown)) return;
    e.stopPropagation();
    const pt = clientToDoc(e.clientX, e.clientY);
    if (cagePoints.length >= 3) {
      const first = cagePoints[0];
      if (Math.hypot(first.x - pt.x, first.y - pt.y) <= 14 * invZoom) {
        updateAndSync((prev) =>
          prev.cage ? { ...prev, cage: { ...prev.cage, phase: 'deform', closed: true } } : prev
        );
        return;
      }
    }
    const newPt: CagePoint = {
      id: `cage-${cageIdCounterRef.current++}`,
      restX: pt.x,
      restY: pt.y,
      x: pt.x,
      y: pt.y,
    };
    updateAndSync((prev) => ({
      ...prev,
      cage: {
        ...(prev.cage ?? { phase: 'define', points: [], selectedPointId: null, showCage: true }),
        points: [...(prev.cage?.points ?? []), newPt],
        selectedPointId: newPt.id,
      },
    }));
  };

  const handleToolbarDragStart = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const bar = toolbarRef.current;
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const originX = rect.left;
    const originY = rect.top;
    const barW = rect.width;
    const barH = rect.height;
    if (toolbarDragCleanupRef.current) toolbarDragCleanupRef.current();

    const handleMove = (ev: PointerEvent) => {
      const maxX = Math.max(8, window.innerWidth - barW - 8);
      const maxY = Math.max(8, window.innerHeight - barH - 8);
      const nextX = Math.max(8, Math.min(maxX, originX + (ev.clientX - startX)));
      const nextY = Math.max(8, Math.min(maxY, originY + (ev.clientY - startY)));
      setToolbarPos({ x: nextX, y: nextY });
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      toolbarDragCleanupRef.current = null;
    };
    toolbarDragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  const modes: { id: TransformMode; label: string }[] = [
    { id: 'affine', label: t('Free') },
    { id: 'perspective', label: t('Perspective') },
    { id: 'mesh', label: t('Mesh') },
    { id: 'puppet', label: t('Puppet') },
    { id: 'cage', label: t('Cage') },
  ];

  const affineMid = (a: Point2D, b: Point2D): Point2D => ({
    x: (a.x + b.x) * 0.5,
    y: (a.y + b.y) * 0.5,
  });

  const affineHandles: Array<{
    key: AffineHandleKey;
    pt: Point2D;
  }> = [
    { key: 'nw', pt: affineQuad[0] },
    { key: 'n', pt: affineMid(affineQuad[0], affineQuad[1]) },
    { key: 'ne', pt: affineQuad[1] },
    { key: 'e', pt: affineMid(affineQuad[1], affineQuad[2]) },
    { key: 'se', pt: affineQuad[2] },
    { key: 's', pt: affineMid(affineQuad[2], affineQuad[3]) },
    { key: 'sw', pt: affineQuad[3] },
    { key: 'w', pt: affineMid(affineQuad[3], affineQuad[0]) },
  ];

  const topMid = affineMid(affineQuad[0], affineQuad[1]);
  const centerPt: Point2D = {
    x: session.x + session.width * 0.5,
    y: session.y + session.height * 0.5,
  };
  const rotStemLen = 28 * invZoom;
  const rotRad = ((session.rotation - 90) * Math.PI) / 180;
  const rotHandlePt: Point2D = {
    x: topMid.x + Math.cos(rotRad) * rotStemLen,
    y: topMid.y + Math.sin(rotRad) * rotStemLen,
  };

  const perspCenter = useMemo(() => getCentroid(quad), [quad]);
  const perspStem = useMemo(
    () => computeOutwardStem(quad[0], quad[1], perspCenter, rotStemLen),
    [quad, perspCenter, rotStemLen]
  );

  const meshCenter = useMemo(
    () => (meshPoints.length > 0 ? getCentroid(meshPoints.flat()) : centerPt),
    [meshPoints, centerPt]
  );
  const meshStem = useMemo(() => {
    if (meshPoints.length < 2 || (meshPoints[0]?.length ?? 0) < 2) return null;
    const topRow = meshPoints[0];
    return computeOutwardStem(topRow[0], topRow[topRow.length - 1], meshCenter, rotStemLen);
  }, [meshPoints, meshCenter, rotStemLen]);

  const outsideRotateHandler =
    mode === 'affine'
      ? handleAffineRotate
      : mode === 'perspective'
        ? handlePerspectiveRotate
        : mode === 'mesh' && meshPoints.length >= 2
          ? handleMeshRotate
          : mode === 'cage' && cageClosed && cagePoints.length >= 3
            ? handleCageRotate
            : null;

  const displayAngleDeg =
    liveRotateDeg !== null
      ? liveRotateDeg
      : mode === 'affine'
        ? normalizeAngleDeg(session.rotation)
        : null;
  const showAngleReadout =
    liveRotateDeg !== null || (mode === 'affine' && Math.abs(session.rotation) >= 0.05);

  const toolbarContent = (
    <div
      ref={toolbarRef}
      data-testid="transform-floating-toolbar"
      data-native-occluder="true"
      onPointerDown={(e) => e.stopPropagation()}
      className={`fixed z-50 max-w-[95vw] flex flex-wrap items-center justify-center gap-1 px-2 py-1 rounded-ui-md bg-ui-floating border shadow-ui-floating text-[11px] text-ui-primary select-none transition-all ${
        attentionPulse ? 'border-ui-accent ring-2 ring-ui-accent' : 'border-ui-default'
      } ${
        toolbarPos ? '' : 'bottom-10 left-1/2 -translate-x-1/2'
      } ${isInteracting ? 'pointer-events-none opacity-40' : 'pointer-events-auto'}`}
      style={toolbarPos ? { left: `${toolbarPos.x}px`, top: `${toolbarPos.y}px` } : undefined}
    >
      <div
        data-testid="transform-toolbar-drag-handle"
        onPointerDown={handleToolbarDragStart}
        title={t('Drag to move toolbar')}
        className="flex items-center px-0.5 py-0.5 text-ui-muted hover:text-ui-primary cursor-grab active:cursor-grabbing"
      >
        <GripVertical className="w-3.5 h-3.5" />
      </div>

      {modes.map((m) => (
        <button
          key={m.id}
          type="button"
          onClick={() => handleSwitchMode(m.id)}
          title={
            m.id === 'affine'
              ? t('Drag a corner to scale, Shift keeps proportions, Ctrl+drag a corner to distort')
              : undefined
          }
          className={`px-1.5 py-0.5 rounded-ui-xs transition-colors cursor-pointer ${
            mode === m.id
              ? 'bg-ui-accent text-ui-accent-contrast font-medium'
              : 'text-ui-secondary hover:bg-ui-control-hover hover:text-ui-primary'
          }`}
        >
          {m.label}
        </button>
      ))}

      <div className="w-px h-4 bg-ui-subtle mx-0.5" />

      {mode === 'puppet' && session.puppet?.selectedPinId && (
        <>
          <button
            type="button"
            title={t('Raise Pin Depth')}
            onClick={() =>
              updateAndSync((prev) =>
                prev.puppet
                  ? {
                      ...prev,
                      puppet: {
                        ...prev.puppet,
                        pins: prev.puppet.pins.map((p) =>
                          p.id === prev.puppet?.selectedPinId
                            ? { ...p, depth: (p.depth ?? 0) + 1 }
                            : p
                        ),
                      },
                    }
                  : prev
              )
            }
            className="p-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
          >
            <ArrowUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            title={t('Lower Pin Depth')}
            onClick={() =>
              updateAndSync((prev) =>
                prev.puppet
                  ? {
                      ...prev,
                      puppet: {
                        ...prev.puppet,
                        pins: prev.puppet.pins.map((p) =>
                          p.id === prev.puppet?.selectedPinId
                            ? { ...p, depth: (p.depth ?? 0) - 1 }
                            : p
                        ),
                      },
                    }
                  : prev
              )
            }
            className="p-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
          >
            <ArrowDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            title={t('Remove Selected Pin')}
            onClick={() =>
              updateAndSync((prev) =>
                prev.puppet
                  ? {
                      ...prev,
                      puppet: {
                        ...prev.puppet,
                        pins: prev.puppet.pins.filter((p) => p.id !== prev.puppet?.selectedPinId),
                        selectedPinId: null,
                      },
                    }
                  : prev
              )
            }
            className="p-1 rounded-ui-xs hover:bg-ui-danger/15 hover:text-ui-danger cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </>
      )}

      <button
        type="button"
        title={t('Rotate 90° Counter-Clockwise')}
        onClick={() => handleRotateBy(-90)}
        className="p-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
      >
        <RotateCcw className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        title={t('Rotate 90° Clockwise')}
        onClick={() => handleRotateBy(90)}
        className="p-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
      >
        <RotateCw className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        title={t('Flip Horizontal')}
        onClick={() => handleFlip('h')}
        className="p-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
      >
        <FlipHorizontal className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        title={t('Flip Vertical')}
        onClick={() => handleFlip('v')}
        className="p-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
      >
        <FlipVertical className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        title={t('Reset Transform')}
        onClick={handleReset}
        className="p-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
      >
        <Undo2 className="w-3.5 h-3.5" />
      </button>

      {mode === 'affine' && dimensions && (
        <>
          <div className="w-px h-4 bg-ui-subtle mx-0.5" />
          <button
            type="button"
            data-testid="transform-fit-canvas-btn"
            title={t('Fit to Canvas')}
            onClick={handleFitToCanvas}
            className="px-1.5 py-0.5 rounded-ui-xs text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover flex items-center gap-1 transition-colors cursor-pointer"
          >
            <Minimize2 className="w-3 h-3" />
            <span>{t('Fit')}</span>
          </button>
          <button
            type="button"
            data-testid="transform-fill-canvas-btn"
            title={t('Fill Canvas')}
            onClick={handleFillCanvas}
            className="px-1.5 py-0.5 rounded-ui-xs text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover flex items-center gap-1 transition-colors cursor-pointer"
          >
            <Maximize2 className="w-3 h-3" />
            <span>{t('Fill')}</span>
          </button>
          <span
            data-testid="transform-size-readout"
            className="px-1.5 py-0.5 rounded-ui-xs bg-ui-control text-ui-muted font-ui-mono tabular-nums text-[10px]"
            title={t('Transformed Dimensions (px)')}
          >
            {`${Math.round(session.width)}×${Math.round(session.height)}`}
          </span>
        </>
      )}

      {showAngleReadout && displayAngleDeg !== null && (
        <button
          type="button"
          data-testid="transform-angle-readout"
          title={t('Click to reset rotation to 0°')}
          onClick={() => {
            if (mode === 'affine') {
              updateAndSync((prev) => ({ ...prev, rotation: 0 }));
            }
          }}
          className="px-1.5 py-0.5 rounded-ui-xs bg-ui-control text-ui-secondary hover:text-ui-primary font-ui-mono tabular-nums text-[10px] cursor-pointer"
        >
          {`${Math.round(displayAngleDeg * 10) / 10}°`}
        </button>
      )}

      <div className="w-px h-4 bg-ui-subtle mx-0.5" />

      <button
        type="button"
        onClick={onApply}
        className="px-2 py-0.5 rounded-ui-xs bg-ui-accent text-ui-accent-contrast hover:opacity-90 flex items-center gap-1 font-medium cursor-pointer"
      >
        <Check className="w-3.5 h-3.5" />
        <span>{t('Apply')}</span>
      </button>
      <button
        type="button"
        onClick={onCancel}
        className="px-2 py-0.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle flex items-center gap-1 cursor-pointer"
      >
        <X className="w-3.5 h-3.5" />
        <span>{t('Cancel')}</span>
      </button>
    </div>
  );

  return (
    <div
      className="absolute inset-0 z-35 pointer-events-none select-none"
      style={{ pointerEvents: navBlocked ? 'none' : undefined }}
    >
      {/* Anchor at document (0,0) for accurate clientToDoc conversion */}
      <div ref={docOriginRef} className="absolute top-0 left-0 w-0 h-0 pointer-events-none" />

      {/* Puppet / Cage interactive placement hit plane */}
      {(mode === 'puppet' || (mode === 'cage' && !cageClosed)) && !navBlocked && (
        <div
          className="absolute inset-0 pointer-events-auto cursor-crosshair"
          onPointerDown={mode === 'puppet' ? handlePuppetSurfaceClick : handleCageSurfaceClick}
        />
      )}

      {/* Lightweight SVG Handle & Wireframe Gizmos (ZERO <canvas>!) */}
      <svg className="absolute inset-0 w-full h-full overflow-visible pointer-events-none">
        {/* Full-viewport outside-box rotation capture plane (Photoshop / CSP style) */}
        {outsideRotateHandler && !navBlocked && (
          <rect
            data-testid="transform-rotate-backdrop"
            x={-100000}
            y={-100000}
            width={200000}
            height={200000}
            fill="transparent"
            className="pointer-events-auto"
            style={{ cursor: ROTATE_CURSOR_CSS }}
            onPointerDown={outsideRotateHandler}
          />
        )}

        {mode === 'affine' && (
          <g>
            <polygon
              data-testid="transform-affine-body"
              points={affineQuad.map((p) => `${p.x},${p.y}`).join(' ')}
              fill="rgba(56, 189, 248, 0.03)"
              stroke="#38bdf8"
              strokeWidth={1.5 * invZoom}
              className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto cursor-move'}
              onPointerDown={handleBodyMove}
            />
            <line
              x1={topMid.x}
              y1={topMid.y}
              x2={rotHandlePt.x}
              y2={rotHandlePt.y}
              stroke="#38bdf8"
              strokeWidth={1.25 * invZoom}
            />
            <circle
              cx={rotHandlePt.x}
              cy={rotHandlePt.y}
              r={5.5 * invZoom}
              fill="#0f172a"
              stroke="#38bdf8"
              strokeWidth={1.75 * invZoom}
              className="pointer-events-none"
            />
            {/* Generous invisible hit circle for effortless mouse & stylus rotation */}
            <circle
              data-testid="transform-rotate-handle"
              cx={rotHandlePt.x}
              cy={rotHandlePt.y}
              r={14 * invZoom}
              fill="transparent"
              className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto'}
              style={{ cursor: ROTATE_CURSOR_CSS }}
              onPointerDown={handleAffineRotate}
            />
            <circle
              cx={centerPt.x}
              cy={centerPt.y}
              r={3 * invZoom}
              fill="none"
              stroke="#38bdf8"
              strokeWidth={1.2 * invZoom}
            />
            {affineHandles.map(({ key, pt }) => {
              const handleCursor = getTransformHandleCursor(
                key,
                session.rotation,
                canvasRotation,
                flipX,
                flipY
              );
              return (
                <g key={key}>
                  <rect
                    x={pt.x - handleSize * 0.5}
                    y={pt.y - handleSize * 0.5}
                    width={handleSize}
                    height={handleSize}
                    fill="#ffffff"
                    stroke="#0284c7"
                    strokeWidth={1.5 * invZoom}
                    className="pointer-events-none"
                  />
                  <rect
                    data-testid={`transform-handle-${key}`}
                    x={pt.x - handleHitSize * 0.5}
                    y={pt.y - handleHitSize * 0.5}
                    width={handleHitSize}
                    height={handleHitSize}
                    fill="transparent"
                    className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto'}
                    style={{ cursor: handleCursor }}
                    onPointerDown={(ev) => {
                      const corner = AFFINE_CORNERS.indexOf(key);
                      if ((ev.ctrlKey || ev.metaKey) && corner >= 0) handleAffineDistort(ev, corner);
                      else handleAffineResize(ev, key);
                    }}
                  />
                </g>
              );
            })}
          </g>
        )}

        {mode === 'perspective' && (
          <g>
            <polygon
              data-testid="transform-perspective-body"
              points={quad.map((p) => `${p.x},${p.y}`).join(' ')}
              fill="rgba(56, 189, 248, 0.03)"
              stroke="#38bdf8"
              strokeWidth={1.5 * invZoom}
              className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto cursor-move'}
              onPointerDown={handlePerspectiveMove}
            />
            <line
              x1={perspStem.mid.x}
              y1={perspStem.mid.y}
              x2={perspStem.tip.x}
              y2={perspStem.tip.y}
              stroke="#38bdf8"
              strokeWidth={1.25 * invZoom}
            />
            <circle
              cx={perspStem.tip.x}
              cy={perspStem.tip.y}
              r={5.5 * invZoom}
              fill="#0f172a"
              stroke="#38bdf8"
              strokeWidth={1.75 * invZoom}
              className="pointer-events-none"
            />
            <circle
              data-testid="transform-rotate-handle"
              cx={perspStem.tip.x}
              cy={perspStem.tip.y}
              r={14 * invZoom}
              fill="transparent"
              className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto'}
              style={{ cursor: ROTATE_CURSOR_CSS }}
              onPointerDown={handlePerspectiveRotate}
            />
            <circle
              cx={perspCenter.x}
              cy={perspCenter.y}
              r={3 * invZoom}
              fill="none"
              stroke="#38bdf8"
              strokeWidth={1.2 * invZoom}
            />
            {quad.map((pt, idx) => (
              <circle
                key={`persp-${idx}`}
                cx={pt.x}
                cy={pt.y}
                r={6.5 * invZoom}
                fill="#ffffff"
                stroke="#0284c7"
                strokeWidth={2 * invZoom}
                className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto cursor-grab'}
                onPointerDown={(e) => {
                  const basePt = { ...pt };
                  startPointerDrag(e, (dx, dy) => {
                    updateAndSync((prev) => {
                      const cur = [...(prev.perspectiveQuad ?? quad)] as [
                        Point2D,
                        Point2D,
                        Point2D,
                        Point2D,
                      ];
                      cur[idx] = { x: basePt.x + dx, y: basePt.y + dy };
                      return { ...prev, perspectiveQuad: cur };
                    });
                  });
                }}
              />
            ))}
          </g>
        )}

        {mode === 'mesh' && meshPoints.length > 0 && (
          <g>
            {meshBoundaryPoly.length >= 4 && (
              <polygon
                data-testid="transform-mesh-body"
                points={meshBoundaryPoly.map((p) => `${p.x},${p.y}`).join(' ')}
                fill="rgba(56, 189, 248, 0.03)"
                stroke="none"
                className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto cursor-move'}
                onPointerDown={handleMeshMove}
              />
            )}
            {meshStem && (
              <>
                <line
                  x1={meshStem.mid.x}
                  y1={meshStem.mid.y}
                  x2={meshStem.tip.x}
                  y2={meshStem.tip.y}
                  stroke="#38bdf8"
                  strokeWidth={1.25 * invZoom}
                />
                <circle
                  cx={meshStem.tip.x}
                  cy={meshStem.tip.y}
                  r={5.5 * invZoom}
                  fill="#0f172a"
                  stroke="#38bdf8"
                  strokeWidth={1.75 * invZoom}
                  className="pointer-events-none"
                />
                <circle
                  data-testid="transform-rotate-handle"
                  cx={meshStem.tip.x}
                  cy={meshStem.tip.y}
                  r={14 * invZoom}
                  fill="transparent"
                  className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto'}
                  style={{ cursor: ROTATE_CURSOR_CSS }}
                  onPointerDown={handleMeshRotate}
                />
              </>
            )}
            {meshPoints.map((row, r) =>
              row.slice(0, -1).map((a, c) => {
                const b = row[c + 1];
                return (
                  <line
                    key={`mh-${r}-${c}`}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke="#38bdf8"
                    strokeOpacity={0.8}
                    strokeWidth={1.25 * invZoom}
                  />
                );
              })
            )}
            {meshPoints.slice(0, -1).map((row, r) =>
              row.map((a, c) => {
                const b = meshPoints[r + 1][c];
                return (
                  <line
                    key={`mv-${r}-${c}`}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke="#38bdf8"
                    strokeOpacity={0.8}
                    strokeWidth={1.25 * invZoom}
                  />
                );
              })
            )}
            {meshPoints.map((row, r) =>
              row.map((pt, c) => (
                <circle
                  key={`mp-${r}-${c}`}
                  cx={pt.x}
                  cy={pt.y}
                  r={5.5 * invZoom}
                  fill="#ffffff"
                  stroke="#0284c7"
                  strokeWidth={1.75 * invZoom}
                  className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto cursor-grab'}
                  onPointerDown={(e) => {
                    const base = { ...pt };
                    startPointerDrag(e, (dx, dy) => {
                      updateAndSync((prev) => {
                        const nextGrid = (prev.meshPoints ?? meshPoints).map((rr, ri) =>
                          ri === r
                            ? rr.map((cc, ci) =>
                                ci === c ? { x: base.x + dx, y: base.y + dy } : cc
                              )
                            : rr
                        );
                        return { ...prev, meshPoints: nextGrid };
                      });
                    });
                  }}
                />
              ))
            )}
          </g>
        )}

        {mode === 'puppet' && (
          <g>
            <polygon
              points={affineQuad.map((p) => `${p.x},${p.y}`).join(' ')}
              fill="none"
              stroke="#38bdf8"
              strokeOpacity={0.45}
              strokeDasharray={`${4 * invZoom} ${3 * invZoom}`}
              strokeWidth={1 * invZoom}
            />
            {puppetPins.map((pin) => {
              const isSelected = session.puppet?.selectedPinId === pin.id;
              return (
                <circle
                  key={pin.id}
                  cx={pin.x}
                  cy={pin.y}
                  r={(isSelected ? 7.5 : 6) * invZoom}
                  fill={isSelected ? '#f59e0b' : '#fbbf24'}
                  stroke="#0f172a"
                  strokeWidth={2 * invZoom}
                  className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto cursor-grab'}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    updateAndSync((prev) =>
                      prev.puppet
                        ? {
                            ...prev,
                            puppet: {
                              ...prev.puppet,
                              pins: prev.puppet.pins.filter((p) => p.id !== pin.id),
                              selectedPinId: null,
                            },
                          }
                        : prev
                    );
                  }}
                  onPointerDown={(e) => {
                    if (e.button === 2) return;
                    const base = { x: pin.x, y: pin.y, rot: pin.rotation ?? 0 };
                    const isRot = e.altKey;
                    updateAndSync((prev) =>
                      prev.puppet ? { ...prev, puppet: { ...prev.puppet, selectedPinId: pin.id } } : prev
                    );
                    startPointerDrag(e, (dx, dy) => {
                      updateAndSync((prev) => {
                        if (!prev.puppet) return prev;
                        return {
                          ...prev,
                          puppet: {
                            ...prev.puppet,
                            pins: prev.puppet.pins.map((p) =>
                              p.id === pin.id
                                ? isRot
                                  ? { ...p, rotation: base.rot + dx * 0.02 }
                                  : { ...p, x: base.x + dx, y: base.y + dy }
                                : p
                            ),
                          },
                        };
                      });
                    });
                  }}
                />
              );
            })}
          </g>
        )}

        {mode === 'cage' && (
          <g>
            {cagePoints.length >= 3 && cageClosed && (
              <polygon
                data-testid="transform-cage-body"
                points={cagePoints.map((p) => `${p.x},${p.y}`).join(' ')}
                fill="rgba(56, 189, 248, 0.05)"
                stroke="#38bdf8"
                strokeWidth={1.5 * invZoom}
                className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto cursor-move'}
                onPointerDown={handleCageMove}
              />
            )}
            {cagePoints.length >= 2 && !cageClosed && (
              <polyline
                points={cagePoints.map((p) => `${p.x},${p.y}`).join(' ')}
                fill="none"
                stroke="#38bdf8"
                strokeWidth={1.5 * invZoom}
              />
            )}
            {cagePoints.map((pt, idx) => (
              <circle
                key={pt.id}
                cx={pt.x}
                cy={pt.y}
                r={6 * invZoom}
                fill={idx === 0 && !cageClosed ? '#22c55e' : '#ffffff'}
                stroke="#0284c7"
                strokeWidth={2 * invZoom}
                className={navBlocked ? 'pointer-events-none' : 'pointer-events-auto cursor-grab'}
                onPointerDown={(e) => {
                  if (!cageClosed && idx === 0 && cagePoints.length >= 3) {
                    e.stopPropagation();
                    updateAndSync((prev) =>
                      prev.cage ? { ...prev, cage: { ...prev.cage, phase: 'deform', closed: true } } : prev
                    );
                    return;
                  }
                  const base = { x: pt.x, y: pt.y };
                  startPointerDrag(e, (dx, dy) => {
                    updateAndSync((prev) => {
                      if (!prev.cage) return prev;
                      return {
                        ...prev,
                        cage: {
                          ...prev.cage,
                          points: prev.cage.points.map((p) =>
                            p.id === pt.id
                              ? cageClosed
                                ? { ...p, x: base.x + dx, y: base.y + dy }
                                : { ...p, x: base.x + dx, y: base.y + dy, restX: base.x + dx, restY: base.y + dy }
                              : p
                          ),
                        },
                      };
                    });
                  });
                }}
              />
            ))}
          </g>
        )}
      </svg>

      {/* Viewport-anchored Floating Transform Toolbar (portaled so it never covers the box or rotation handle) */}
      {typeof document !== 'undefined' ? createPortal(toolbarContent, document.body) : toolbarContent}
    </div>
  );
};
