import React from 'react';
import {
  CanvasDimensions,
  BrushSettings,
  LayerItem,
  CanvasSelection,
  TransformSession,
  TextSettings,
  ToolType,
  FillMethod,
  FillSettings,
  LiquifySettings,
  SoftProofSettings,
  CanvasColorMode,
  ShapeDragPreview,
  GradientDragPreview,
  GradientMeshState,
  GradientSettings,
  RetouchSettings,
  PenPathSession,
  PenToolSettings,
  AnimationTimeline as AnimationTimelineType,
} from '../../types/editor';
import type { CloneSourceIndicator } from '../../hooks/drawing/useRetouchTool';
import type { GradientMeshMarqueeRect } from '../../hooks/drawing/useGradientTool';
import type { FillAreaPreview } from '../../hooks/drawing/easyFillPreview';
import type { LassoFillPreview } from '../../hooks/drawing/useShapeAndFillTools';
import type { QuickShapePreviewState } from '../../utils/quickShapeEngine';
import type { FrameEditOverlay } from '../../utils/frameEditGeometry';
import { ROTATE_CURSOR_CSS, CanvasNavigationHandle } from '../../hooks/useCanvasNavigation';
import { PerspectiveRuler, StraightRuler, ConstraintAxis } from '../../types/perspective';
import { ModifierAction, ResizeCanvasOptions } from '../../types/settings';
import { ExternalFileDropPayloadKind } from '../../utils/fileDropImport';
import type { AnimationCelInsertMode } from '../../utils/animationEngine';
import type { SymbolAction } from '../../utils/layerSymbols';
import type { WorkspaceCommandHandlers } from '../CommandBar';
import { isNaturalPaintBrush } from '../../utils/brushMath';

export const PIPETTE_CURSOR_CSS = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24'%3E%3Cg stroke='%23000000' stroke-width='3.5' stroke-linecap='round' stroke-linejoin='round' fill='none'%3E%3Cpath d='m14 7 3 3'/%3E%3Cpath d='M16.6 5.6a2.12 2.12 0 0 1 3 3L7 20.6 2 22l1.4-5L16.6 5.6z'/%3E%3C/g%3E%3Cg stroke='%23ffffff' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round' fill='none'%3E%3Cpath d='m14 7 3 3'/%3E%3Cpath d='M16.6 5.6a2.12 2.12 0 0 1 3 3L7 20.6 2 22l1.4-5L16.6 5.6z'/%3E%3C/g%3E%3C/svg%3E") 2 22, crosshair`;

export type SelectionCombineCursorMode = 'replace' | 'add' | 'subtract' | 'intersect';

export type SelectionCombineCursorTool = 'select-rect' | 'select-lasso' | 'select-wand';

const SELECTION_COMBINE_BADGE_LAYERS: Record<
  Exclude<SelectionCombineCursorMode, 'replace'>,
  { black: string; white: string }
> = {
  add: {
    black: `<path d='M22 6h6M25 3v6'/>`,
    white: `<path d='M22 6h6M25 3v6'/>`,
  },
  subtract: {
    black: `<path d='M22 6h6'/>`,
    white: `<path d='M22 6h6'/>`,
  },
  intersect: {
    black:
      `<g stroke-width='3.0'>` +
      `<rect x='20.5' y='2' width='6' height='6' rx='0.8'/>` +
      `<rect x='24' y='5.5' width='6' height='6' rx='0.8'/>` +
      `</g>`,
    white:
      `<g stroke-width='1.35'>` +
      `<rect x='20.5' y='2' width='6' height='6' rx='0.8'/>` +
      `<rect x='24' y='5.5' width='6' height='6' rx='0.8'/>` +
      `</g>` +
      `<rect x='24' y='5.5' width='2.5' height='2.5' fill='#ffffff' stroke='none'/>`,
  },
};

/**
 * High-contrast dual-stroke (black outer halo + crisp white inner stroke) SVG cursors
 * for selection tools so they remain unmistakably visible on gray, light, and dark backgrounds
 * while clearly indicating the active selection tool next to the precision crosshair.
 */
function buildDualStrokeCursorCss(
  iconPaths: string,
  hotspotX = 10,
  hotspotY = 10,
  combineMode: SelectionCombineCursorMode = 'replace'
): string {
  const crosshairPaths =
    `<path d='M10 2v5M10 13v5M2 10h5M13 10h5'/>` +
    `<circle cx='10' cy='10' r='0.8' fill='#ffffff'/>`;
  const badge = combineMode === 'replace' ? null : SELECTION_COMBINE_BADGE_LAYERS[combineMode];
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='32' height='32' viewBox='0 0 32 32'>` +
    `<g stroke='#000000' stroke-width='3.6' stroke-linecap='round' stroke-linejoin='round' fill='none'>${crosshairPaths}${iconPaths}${badge ? badge.black : ''}</g>` +
    `<g stroke='#ffffff' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round' fill='none'>${crosshairPaths}${iconPaths}${badge ? badge.white : ''}</g>` +
    `</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${hotspotX} ${hotspotY}, crosshair`;
}

const SELECT_RECT_ICON_PATHS =
  `<path d='M16 17h3M22 17h3M28 17v3M28 23v3M25 26h-3M19 26h-3M16 23v-3'/>`;

const SELECT_LASSO_ICON_PATHS =
  `<ellipse cx='22.5' cy='20.5' rx='6' ry='4.5'/><circle cx='18.5' cy='24.5' r='1.3'/><path d='M18 25.8c-1.2 1.2-1.8 2.4-1.2 3.7'/>`;

const SELECT_WAND_ICON_PATHS =
  `<path d='M16.5 27.5L25 19'/><path d='M25 15v2.5M25 21.5V24M21 19h2.5M27.5 19H30M22.2 16.2l1.4 1.4M26.4 20.4l1.4 1.4M27.8 16.2l-1.4 1.4'/>`;

function buildCombineCursorSet(
  iconPaths: string
): Record<SelectionCombineCursorMode, string> {
  return {
    replace: buildDualStrokeCursorCss(iconPaths, 10, 10, 'replace'),
    add: buildDualStrokeCursorCss(iconPaths, 10, 10, 'add'),
    subtract: buildDualStrokeCursorCss(iconPaths, 10, 10, 'subtract'),
    intersect: buildDualStrokeCursorCss(iconPaths, 10, 10, 'intersect'),
  };
}

export const SELECTION_COMBINE_CURSORS: Record<
  SelectionCombineCursorTool,
  Record<SelectionCombineCursorMode, string>
> = {
  'select-rect': buildCombineCursorSet(SELECT_RECT_ICON_PATHS),
  'select-lasso': buildCombineCursorSet(SELECT_LASSO_ICON_PATHS),
  'select-wand': buildCombineCursorSet(SELECT_WAND_ICON_PATHS),
};

export const SELECT_RECT_CURSOR_CSS = SELECTION_COMBINE_CURSORS['select-rect'].replace;

export const SELECT_LASSO_CURSOR_CSS = SELECTION_COMBINE_CURSORS['select-lasso'].replace;

export const SELECT_WAND_CURSOR_CSS = SELECTION_COMBINE_CURSORS['select-wand'].replace;

export const SELECT_PEN_CURSOR_CSS = buildDualStrokeCursorCss(
  `<path d='M17 28l1.2-4.2L25.5 16.5a1.8 1.8 0 0 1 2.5 2.5L20.7 26.3 17 28z'/><path d='M24.5 26.5h5M27 24v5'/>`
);

export const SELECT_ERASER_CURSOR_CSS = buildDualStrokeCursorCss(
  `<path d='M18.5 27h6l4-4a1.6 1.6 0 0 0 0-2.3l-2.8-2.8a1.6 1.6 0 0 0-2.3 0l-5.8 5.8a1.6 1.6 0 0 0 0 2.3l.9 1z'/><path d='M24.5 28.5h5'/>`
);

export interface CanvasAreaProps {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  dimensions: CanvasDimensions;
  brushSettings: BrushSettings;
  onUpdateBrushSettings: (newSettings: Partial<BrushSettings>) => void;
  zoom: number;
  pan: { x: number; y: number };
  rotation: number;
  flipX?: boolean;
  flipY?: boolean;
  navigation?: CanvasNavigationHandle;
  /**
   * Continuous Scroll — pointerdown interception for seamless neighbor-page
   * activation (pen/mouse). Returns true when consumed (handoff started).
   */
  onNeighborPointerDown?: (clientX: number, clientY: number) => boolean;
  isSpaceDown: boolean;
  isShiftDown: boolean;
  isCtrlDown?: boolean;
  isAltDown?: boolean;
  heldModifierAction?: ModifierAction;
  isRotateModifier: boolean;
  isPanning: boolean;
  isRotating: boolean;
  isZoomDragging?: boolean;
  onStartPan: (e: React.PointerEvent) => void;
  onStartRotate: (e: React.PointerEvent) => void;
  onStartZoomDrag?: (e: React.PointerEvent) => void;
  onSampleColor?: (pt: { x: number; y: number }, commit?: boolean) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onFlipHorizontal?: () => void;
  onResetZoom?: () => void;
  isHovering: boolean;
  cursorPos: { x: number; y: number } | null;
  onPointerDown: (e: React.PointerEvent<HTMLElement>, coalesced?: PointerEvent[]) => void;
  onPointerMove: (e: React.PointerEvent<HTMLElement>, coalesced?: PointerEvent[], predicted?: PointerEvent[]) => void;
  onPointerUp: (e: React.PointerEvent<HTMLElement>) => void;
  predictedCanvasRef?: React.RefObject<HTMLCanvasElement | null>;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  layers: LayerItem[];
  getEffectiveOpacity: (layer: LayerItem) => number;
  isLayerEffectivelyVisible: (layer: LayerItem) => boolean;
  interactionRef: React.RefObject<HTMLDivElement | null>;
  showCheckerboard?: boolean;
  showCanvasShadow?: boolean;
  hasOpenDocument?: boolean;
  peers?: import('../../types/multiplayer').CollabPeer[];
  peerCursorStore?: import('../../utils/peerCursorStore').PeerCursorStore;
  activePings?: Array<{ id: string; x: number; y: number; color: string; name: string }>;
  /** TASK-214 — enables pointer-events on the transparent PDF text selection layer. */
  pdfTextSelectMode?: boolean;
  tool?: ToolType;
  selection?: CanvasSelection | null;
  onDeselect?: () => void;
  onTransformSelection?: () => void;
  onFillScreentone?: () => void;
  onFillColor?: () => void;
  onClearSelection?: () => void;
  onDeleteOutsideSelection?: () => void;
  onCutSelection?: () => void;
  onCopySelection?: () => void;
  onPasteSelection?: () => void;
  onMoveSelectionToNewLayer?: () => void;
  onInvertSelection?: () => void;
  onExpandSelection?: () => void;
  onContractSelection?: () => void;
  onFeatherSelection?: () => void;
  transformSession?: TransformSession | null;
  onUpdateTransformSession?: (updater: (prev: TransformSession) => TransformSession) => void;
  onApplyTransform?: () => void;
  onCancelTransform?: () => void;
  textSession?: {
    x: number;
    y: number;
    settings: TextSettings;
    editingLayerId?: string | null;
  } | null;
  onUpdateTextSettings?: (updater: (prev: TextSettings) => TextSettings) => void;
  onMoveTextSession?: (x: number, y: number) => void;
  onConfirmText?: () => void;
  onCancelText?: () => void;
  onDeleteText?: () => void;
  textDragPreview?: { start: { x: number; y: number }; end: { x: number; y: number } } | null;
  perspectiveRuler?: PerspectiveRuler | null;
  onUpdatePerspectiveRuler?: (ruler: PerspectiveRuler | null) => void;
  straightRuler?: StraightRuler | null;
  onUpdateStraightRuler?: (ruler: StraightRuler | null) => void;
  activeLockedAxis?: ConstraintAxis | null;
  isDrawing?: boolean;
  is3DLayerOpen?: boolean;
  initial3DFile?: File | null;
  onClose3DLayer?: () => void;
  onInsertRasterLayer?: (layer: LayerItem, canvas: HTMLCanvasElement) => void;
  onBake3DSuccess?: (layer: LayerItem) => void;
  liquifySettings?: LiquifySettings;
  onUpdateLiquifySettings?: (newSettings: Partial<LiquifySettings>) => void;
  fillSettings?: FillSettings;
  onUpdateFillSettings?: (newSettings: Partial<FillSettings>) => void;
  primaryColor?: string;
  onSwapColors?: () => void;
  showCursorCoordinates?: boolean;
  showPressureInStatusBar?: boolean;
  frameDragPreview?: { mode: 'create' | 'divide'; start: { x: number; y: number }; end: { x: number; y: number } } | null;
  frameEditOverlay?: FrameEditOverlay | null;
  shapeDragPreview?: ShapeDragPreview | null;
  quickShapePreview?: QuickShapePreviewState | null;
  lassoFillPreview?: LassoFillPreview | null;
  fillAreaPreview?: FillAreaPreview | null;
  gradientDragPreview?: GradientDragPreview | null;
  gradientMesh?: GradientMeshState | null;
  gradientMeshMarqueeRect?: GradientMeshMarqueeRect | null;
  isRotatingGradientMesh?: boolean;
  gradientSettings?: GradientSettings;
  onApplyGradientMesh?: () => void;
  onCancelGradientMesh?: () => void;
  onStartRotateGradientMesh?: (e: React.PointerEvent<HTMLElement>) => void;
  retouchSettings?: RetouchSettings;
  onUpdateRetouchSettings?: (newSettings: Partial<RetouchSettings>) => void;
  cloneSourceIndicator?: CloneSourceIndicator | null;
  penSession?: PenPathSession | null;
  penSettings?: PenToolSettings;
  onCommitPenPath?: () => void;
  onCancelPenPath?: () => void;
  onToggleClosePenPath?: () => void;
  secondaryColor?: string;
  animationTimeline?: AnimationTimelineType | null;
  onUpdateAnimationTimeline?: (timeline: AnimationTimelineType) => void;
  onAddAnimationCel?: (frameIndex: number) => void;
  onAnimationCelAction?: (mode: AnimationCelInsertMode, targetFrame: number) => void;
  onSymbolAction?: (action: SymbolAction) => string | null;
  onCollectCels?: () => void;
  onAddCelTrack?: () => void;
  onDeleteAnimationCel?: (frameIndex: number) => void;
  onSelectCelLayer?: (layerId: string) => void;
  onRenameCelLayer?: (layerId: string, name: string) => void;
  softProofSettings?: SoftProofSettings;
  valueCheckEnabled?: boolean;
  onViewportReady?: (viewport: HTMLDivElement) => void;
  activeLayerId?: string;
  colorMode?: CanvasColorMode;
  isExternalFileDropActive?: boolean;
  externalFileDropKind?: ExternalFileDropPayloadKind;
  onApplyResizeCanvas?: (options: ResizeCanvasOptions) => void;
  commandHandlers?: WorkspaceCommandHandlers;
}

export type CursorRotationSource = 'none' | 'direction' | 'tilt' | 'twist';

export interface BrushCursorRotationSpec {
  /** Whether the brush cursor dynamically rotates on canvas. */
  enabled: boolean;
  /** Which input drives dynamic cursor rotation. */
  source: CursorRotationSource;
  /**
   * Static orientation offset in degrees so the tip silhouette aligns with the painted stroke
   * (e.g. +90° for Natural Paint procedural bristle tips whose bristles span horizontally along X,
   * whereas BristleRibbonEngine spreads bristles perpendicular to the stroke tangent along (-ty, tx)).
   */
  orientationOffsetDeg: number;
}

export interface CursorConfig {
  activeToolSize: number;
  tipAspect: number;
  thicknessRatio: number;
  thicknessVertical: boolean;
  tipAngleDeg: number;
  orientationOffsetDeg: number;
  followDirection?: boolean;
  rotationSource: CursorRotationSource;
  naturalPaintMode?: boolean;
  dynamicDirDeg?: number;
  twistDeg?: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
}

export function normalizeAngleDeg(deg: number): number {
  let a = deg % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  return a;
}

/**
 * Resolves whether a brush's on-canvas cursor silhouette should rotate dynamically,
 * which input drives its rotation (stroke direction, pen tilt, or barrel twist),
 * and any static orientation offset needed to match the rendered stroke geometry.
 */
export function resolveBrushCursorRotationSpec(
  bs: Partial<BrushSettings> | undefined,
  tool: ToolType
): BrushCursorRotationSpec {
  if (!bs || (tool !== 'brush' && tool !== 'decoration' && tool !== 'eraser')) {
    return { enabled: false, source: 'none', orientationOffsetDeg: 0 };
  }

  const naturalMode = isNaturalPaintBrush(bs);
  const angleDyn = bs.customTipAngleDynamics;

  let autoSource: CursorRotationSource = 'none';
  if (angleDyn === 'tilt') {
    autoSource = 'tilt';
  } else if (angleDyn === 'twist') {
    autoSource = 'twist';
  } else if (
    angleDyn === 'direction' ||
    angleDyn === 'direction-random' ||
    angleDyn === 'initial-direction'
  ) {
    autoSource = 'direction';
  } else if (naturalMode) {
    autoSource = 'direction';
  }

  // Respect explicit per-brush override from the "This brush rotates" checkbox
  if (bs.rotateCursor === false) {
    return { enabled: false, source: 'none', orientationOffsetDeg: 0 };
  }

  const enabled = bs.rotateCursor === true || autoSource !== 'none';
  if (!enabled) {
    return { enabled: false, source: 'none', orientationOffsetDeg: 0 };
  }

  const source: CursorRotationSource = autoSource !== 'none' ? autoSource : 'direction';
  const isNaturalProceduralTip =
    naturalMode &&
    source === 'direction' &&
    (!bs.bristle?.profile || bs.bristle.profile !== 'custom');
  const orientationOffsetDeg = isNaturalProceduralTip ? 90 : 0;

  return { enabled: true, source, orientationOffsetDeg };
}

export function computeEffectiveCursorAngleDeg(
  cfg: Pick<
    CursorConfig,
    'tipAngleDeg' | 'orientationOffsetDeg' | 'followDirection' | 'dynamicDirDeg' | 'twistDeg'
  >
): number {
  return (
    cfg.tipAngleDeg +
    cfg.orientationOffsetDeg +
    (cfg.followDirection ? (cfg.dynamicDirDeg ?? 0) + (cfg.twistDeg ?? 0) : 0)
  );
}

export function computeNextDynamicCursorAngleDeg(params: {
  source: CursorRotationSource;
  currentDeg: number;
  hasCurrent: boolean;
  sdx: number;
  sdy: number;
  canvasRotationDeg: number;
  flipX: boolean;
  flipY: boolean;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
}): { angleDeg: number; updated: boolean } {
  const {
    source,
    currentDeg,
    hasCurrent,
    sdx,
    sdy,
    canvasRotationDeg,
    flipX,
    flipY,
    tiltX = 0,
    tiltY = 0,
    twist = 0,
  } = params;

  if (source === 'none') {
    return { angleDeg: currentDeg, updated: false };
  }

  if (source === 'twist') {
    if (Number.isFinite(twist)) {
      return { angleDeg: normalizeAngleDeg(twist), updated: true };
    }
    return { angleDeg: currentDeg, updated: false };
  }

  if (source === 'tilt') {
    const tiltLen = Math.hypot(tiltX, tiltY);
    if (tiltLen > 3) {
      const targetDeg = (Math.atan2(tiltX, -tiltY) * 180) / Math.PI;
      if (!hasCurrent) {
        return { angleDeg: normalizeAngleDeg(targetDeg), updated: true };
      }
      const delta = normalizeAngleDeg(targetDeg - currentDeg);
      return { angleDeg: normalizeAngleDeg(currentDeg + delta * 0.65), updated: true };
    }
    return { angleDeg: currentDeg, updated: false };
  }

  // source === 'direction'
  const distSq = sdx * sdx + sdy * sdy;
  if (distSq < 9) {
    return { angleDeg: currentDeg, updated: false };
  }
  const dist = Math.sqrt(distSq);
  const rad = (-canvasRotationDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const cdx = (sdx * c - sdy * s) * (flipX ? -1 : 1);
  const cdy = (sdx * s + sdy * c) * (flipY ? -1 : 1);
  const targetDeg = (Math.atan2(cdy, cdx) * 180) / Math.PI;

  if (!hasCurrent) {
    return { angleDeg: normalizeAngleDeg(targetDeg), updated: true };
  }
  const delta = normalizeAngleDeg(targetDeg - currentDeg);
  const blend = Math.min(0.85, 0.35 + dist * 0.03);
  return { angleDeg: normalizeAngleDeg(currentDeg + delta * blend), updated: true };
}

export interface CursorStyleParams {
  isOverCanvas: boolean;
  isResizingBrush: boolean;
  heldModifierAction: ModifierAction;
  isZoomDragging: boolean;
  isRotating: boolean;
  isRotateModifier: boolean;
  isPanning: boolean;
  isSpaceDown: boolean;
  isResizeCanvasOpen?: boolean;
  tool: ToolType;
  fillMethod?: FillMethod;
  /**
   * TASK-214 follow-up: whether the custom brush cursor (DOM ring or engine-drawn
   * tip) is actually active for the current tool + runtime state. `cursor: none`
   * is only safe to apply while it is — e.g. on web with the engine running the
   * DOM ring is hidden for native stroke tools and the engine tip only follows
   * pen hover, so a mouse hover (`buttons: 0`) would otherwise leave the canvas
   * with no visible cursor at all. Callers must pass the real flag; the fallback
   * keeps the OS cursor visible so it can never vanish.
   */
  customCursorActive: boolean;
  selectionCombineMode?: SelectionCombineCursorMode;
}

export function extractCoalescedEvents(e: React.PointerEvent<HTMLElement>): PointerEvent[] {
  const native = e.nativeEvent;
  if (!native) return [];
  // Per W3C Pointer Events spec, pointerdown represents a single contact event;
  // some Windows/WebView2 stylus drivers emit stale or DPI-offset coalesced packets on pointerdown.
  if (native.type === 'pointerdown') {
    return [native];
  }
  if (typeof native.getCoalescedEvents === 'function') {
    try {
      const coalesced = native.getCoalescedEvents();
      if (coalesced && coalesced.length > 0) {
        const last = coalesced[coalesced.length - 1];
        // Guard against Chromium/WebView2 Windows Ink DPI coordinate-space mismatch where
        // getCoalescedEvents() diverges from the dispatching PointerEvent's clientX/clientY.
        if (
          last &&
          Number.isFinite(last.clientX) &&
          Number.isFinite(last.clientY) &&
          Math.hypot(last.clientX - native.clientX, last.clientY - native.clientY) <= 1.5
        ) {
          const nativePid = typeof native.pointerId === 'number' ? native.pointerId : null;
          const nativeFarFromOrigin = Math.hypot(native.clientX, native.clientY) > 50;
          let allValid = true;
          for (let i = 0; i < coalesced.length; i++) {
            const ev = coalesced[i];
            if (!ev || !Number.isFinite(ev.clientX) || !Number.isFinite(ev.clientY)) {
              allValid = false;
              break;
            }
            if (
              nativePid !== null &&
              typeof ev.pointerId === 'number' &&
              ev.pointerId !== nativePid
            ) {
              allValid = false;
              break;
            }
            // Reject uninitialized (0, 0) intermediate Chromium/WebView2 coalesced packets
            // when the dispatching event and adjacent packet are far away from the origin.
            if (
              nativeFarFromOrigin &&
              i + 1 < coalesced.length &&
              ev.clientX === 0 &&
              ev.clientY === 0
            ) {
              const next = coalesced[i + 1];
              if (next && Math.hypot(next.clientX, next.clientY) > 50) {
                allValid = false;
                break;
              }
            }
            // Reject an isolated single-packet interior teleport that shoots >250px away
            // and immediately returns to its neighbors within the same coalesced batch.
            if (i > 0 && i + 1 < coalesced.length) {
              const prev = coalesced[i - 1];
              const next = coalesced[i + 1];
              if (prev && next) {
                const dPrev = Math.hypot(ev.clientX - prev.clientX, ev.clientY - prev.clientY);
                const dNext = Math.hypot(next.clientX - ev.clientX, next.clientY - ev.clientY);
                const dSpan = Math.hypot(next.clientX - prev.clientX, next.clientY - prev.clientY);
                if (dPrev > 250 && dNext > 250 && dSpan < Math.min(dPrev, dNext) * 0.2) {
                  allValid = false;
                  break;
                }
              }
            }
          }
          if (allValid) {
            return coalesced as unknown as PointerEvent[];
          }
        }
      }
    } catch {}
  }
  return [native];
}

export function extractPredictedEvents(e: React.PointerEvent<HTMLElement>): PointerEvent[] {
  const native = e.nativeEvent;
  if (native && typeof native.getPredictedEvents === 'function') {
    try {
      const predicted = native.getPredictedEvents();
      if (predicted && predicted.length > 0) {
        return predicted as unknown as PointerEvent[];
      }
    } catch {}
  }
  return [];
}

export function formatArtboardTransform(
  pan: { x: number; y: number },
  zoom: number,
  rotation: number,
  flipX: boolean,
  flipY: boolean,
  dimensions: CanvasDimensions
): string {
  const sx = (flipX ? -1 : 1) * zoom;
  const sy = (flipY ? -1 : 1) * zoom;
  return `translate3d(${pan.x}px, ${pan.y}px, 0) rotate(${rotation}deg) scale(${sx}, ${sy}) translate3d(${-dimensions.width / 2}px, ${-dimensions.height / 2}px, 0)`;
}

export function formatCursorRingTransform(
  x: number,
  y: number,
  rotation: number,
  flipX: boolean,
  flipY: boolean,
  tipAngleDeg: number
): string {
  const fx = flipX ? -1 : 1;
  const fy = flipY ? -1 : 1;
  return `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%) rotate(${rotation}deg) scale(${fx}, ${fy}) rotate(${tipAngleDeg}deg)`;
}

/**
 * Firefox's WebGPU surface/present is not compatible with the engine's wgpu
 * webgpu backend (the canvas stays black even though engine logic runs), so
 * hiding the OS cursor for the engine-drawn brush ring would leave the canvas
 * with no visible cursor at all. Keep the OS cursor on Firefox; Chromium-based
 * browsers remain the primary supported target.
 */
export function isFirefoxBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /Firefox\//.test(ua) && !/Seamonkey|Waterfox/.test(ua);
}

export function getCursorStyle({
  isOverCanvas,
  isResizingBrush,
  heldModifierAction,
  isZoomDragging,
  isRotating,
  isRotateModifier,
  isPanning,
  isSpaceDown,
  isResizeCanvasOpen = false,
  tool,
  fillMethod,
  customCursorActive,
  selectionCombineMode = 'replace',
}: CursorStyleParams): React.CSSProperties {
  if (isResizingBrush || heldModifierAction === 'brush-size') {
    return { cursor: 'ew-resize' };
  }
  if (isZoomDragging || heldModifierAction === 'zoom-drag') {
    return { cursor: 'zoom-in' };
  }
  if (isRotating || isRotateModifier || heldModifierAction === 'rotate') {
    return { cursor: ROTATE_CURSOR_CSS };
  }
  if (isPanning) {
    return { cursor: 'grabbing' };
  }
  if (isSpaceDown || heldModifierAction === 'pan') {
    return { cursor: 'grab' };
  }
  if (isResizeCanvasOpen) {
    return { cursor: 'default' };
  }
  if (tool === 'pipette' || heldModifierAction === 'eyedropper') {
    return { cursor: PIPETTE_CURSOR_CSS };
  }
  if (tool === 'text') {
    return { cursor: 'text' };
  }
  if (tool === 'easy-fill' || (tool === 'fill' && fillMethod === 'paint-unfilled')) {
    // TASK-214 follow-up: hide the OS cursor only while the custom brush cursor
    // is actually active; otherwise fall back so it can never vanish on hover.
    if (isOverCanvas && customCursorActive && !isFirefoxBrowser()) {
      return { cursor: 'none' };
    }
    return { cursor: isOverCanvas && !isFirefoxBrowser() ? 'crosshair' : 'default' };
  }
  if (tool === 'select-rect') {
    return { cursor: SELECTION_COMBINE_CURSORS['select-rect'][selectionCombineMode] };
  }
  if (tool === 'select-lasso') {
    return { cursor: SELECTION_COMBINE_CURSORS['select-lasso'][selectionCombineMode] };
  }
  if (
    tool === 'fill' &&
    (fillMethod === 'lasso' || fillMethod === 'lasso-erase' || fillMethod === 'enclose-and-fill')
  ) {
    return { cursor: SELECT_LASSO_CURSOR_CSS };
  }
  if (tool === 'select-wand') {
    return { cursor: SELECTION_COMBINE_CURSORS['select-wand'][selectionCombineMode] };
  }
  if (tool === 'select-pen') {
    return { cursor: isOverCanvas ? SELECT_PEN_CURSOR_CSS : 'default' };
  }
  if (tool === 'select-eraser') {
    return { cursor: isOverCanvas ? SELECT_ERASER_CURSOR_CSS : 'default' };
  }
  if (
    tool === 'fill' ||
    tool === 'gradient' ||
    tool === 'frame' ||
    tool === 'shape' ||
    tool === 'pen'
  ) {
    return { cursor: 'crosshair' };
  }
  if (tool === 'liquify' || tool === 'retouch') {
    if (isOverCanvas && customCursorActive && !isFirefoxBrowser()) {
      return { cursor: 'none' };
    }
    // Fallback stays visible: crosshair over the canvas marks the stroke landing
    // point while the custom cursor is inactive (TASK-214 follow-up). Firefox
    // keeps its plain default cursor (engine presence is broken there).
    return { cursor: isOverCanvas && !isFirefoxBrowser() ? 'crosshair' : 'default' };
  }
  if (tool === 'transform' || tool === '3d') {
    return { cursor: 'default' };
  }
  if (
    tool === 'brush' ||
    tool === 'decoration' ||
    tool === 'eraser'
  ) {
    // TASK-214 follow-up: `cursor: none` is gated on the custom brush cursor
    // actually being active. On web with the engine running the DOM ring is
    // hidden for these tools and the engine tip only follows pen hover, so a
    // mouse hover (buttons: 0) must keep a visible fallback cursor instead of
    // vanishing. See CursorStyleParams.customCursorActive.
    if (isOverCanvas && customCursorActive && !isFirefoxBrowser()) {
      return { cursor: 'none' };
    }
    return { cursor: isOverCanvas && !isFirefoxBrowser() ? 'crosshair' : 'default' };
  }
  return { cursor: isOverCanvas ? 'crosshair' : 'default' };
}
