import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BrushSettings, CanvasDimensions, LayerItem, ToolType } from '../types/editor';
import { isBackgroundLayerId } from './drawing/types';
import { CanvasNavigationHandle } from './useCanvasNavigation';
import {
  selectIsAnyModalOpen,
  uiStoreActions,
  useAnimationCameraStore,
  useLayerMotionStore,
  useDocumentStore,
  useToolStore,
  useUiStore,
  useUpdaterStore,
  useWorkspaceStore,
} from '../stores';
import {
  DEFAULT_INTERFACE_SCALE,
  INTERFACE_SCALE_APPLIED_EVENT,
  getEffectivePhysicalDpr,
} from '../utils/interfaceScale';
import { getEffectiveModifierKeysForTool } from '../utils/shortcutManager';
import {
  CURSOR_PRO_OPTIONS_CHANGE_EVENT,
  CURSOR_PRO_OPTIONS_STORAGE_KEY,
  OCCLUDERS_DIRTY_EVENT,
  STABILIZER_MODE_CHANGE_EVENT,
  STABILIZER_MODE_STORAGE_KEY,
  SYMMETRY_RULER_CHANGE_EVENT,
  SYMMETRY_RULER_STORAGE_KEY,
  canNativeEngineHandleBrush,
  classifyNativeTool,
  clearNativeCanvas,
  clearUploadedBrushTextureCache,
  extractNativeModifierKeyBindings,
  fnv1aHashHex,
  initNativeEngineBridge,
  isNativeCanvasActive,
  isNativeStrokeTool,
  loadCursorProOptions,
  loadStabilizerModeConfig,
  loadSymmetryRulerPref,
  NativeCursorProOptions,
  NativeStabilizerModeConfig,
  NativeSymmetryRulerConfig,
  NativeUiRect,
  NativeWheelNavMode,
  parseCssColorToRgba,
  sanitizeCursorProOptions,
  sanitizeStabilizerModeConfig,
  sanitizeSymmetryRulerPref,
  setNativeAppearance,
  setNativeCamera,
  setNativeCursor,
  setNativeCursorProOptions,
  setNativeCursorShape,
  setNativeDocument,
  setNativeMaskMode,
  setNativeOccludedRects,
  setNativePolicy,
  setNativePressureCurve,
  setNativeRulers,
  setNativeStabilizerMode,
  setNativeSymmetryRuler,
  setNativeViewport,
  subscribeNativeCamera,
  subscribeNativeCanvasActive,
  subscribeNativeDeviceRecovered,
  subscribeNativePointerStat,
  subscribeNativeStrokeCommitted,
  subscribeNativeViewportInvalidated,
  syncNativeFullBrushConfig,
  toDocSpaceSymmetryRuler,
} from '../utils/nativeEngineBridge';
import { recoveryService } from '../services/recoveryService';
import {
  getBrushTipCursorShape,
  resolveBrushTipDataUrl,
  resolveBrushTipImage,
  TipCursorShape,
} from '../utils/brushOutline';
import { preloadTipImage } from '../utils/brushStorage';
import { resolveBrushCursorRotationSpec } from '../components/canvasArea/types';

export interface UseNativeEngineViewportParams {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  navigation?: CanvasNavigationHandle;
  dimensions: CanvasDimensions;
  showCheckerboard: boolean;
  hasOpenDocument: boolean;
  tool: ToolType;
  brushSettings: BrushSettings;
  primaryColor: string;
  activeLayer?: LayerItem | null;
  isMaskMode?: boolean;
  isSquare: boolean;
  thicknessRatio: number;
  thicknessVertical: boolean;
  tipAngleDeg: number;
  isResizingBrush: boolean;
  isSpaceDown: boolean;
  isPanning: boolean;
  isRotating: boolean;
  isZoomDragging: boolean;
  isRotateModifier: boolean;
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
}

const FOCUS_HUD_TESTIDS = new Set([
  'focus-exit-cluster',
  'focus-tool-rail',
  'focus-brush-sliders-hud',
  'focus-quick-action-dock',
  'focus-color-card',
  'focus-view-state-indicators',
  'focus-hud-settings-popover',
  'focus-quick-action-customize-popover',
]);

const OCCLUDER_SELECTOR = [
  '[data-native-occluder="true"]',
  '[role="dialog"]',
  '[aria-modal="true"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-chrome-floating="true"]',
  '[data-testid="floating-brush-pill"]',
  '[data-testid="quick-brush-panel"]',
  '[data-testid="collab-room-overlay"]',
  '[data-testid="collab-follow-banner"]',
  '[data-testid^="focus-hud"]',
  '[data-testid="focus-exit-cluster"]',
  '[data-testid="focus-tool-rail"]',
  '[data-testid="focus-brush-sliders-hud"]',
  '[data-testid="focus-quick-action-dock"]',
  '[data-testid="focus-color-card"]',
  '[data-testid="focus-view-state-indicators"]',
  '[data-testid="focus-quick-action-customize-popover"]',
  '[data-testid*="popover"]',
  '[data-testid*="modal"]',
  '[data-testid*="context-menu"]',
  '[data-testid*="dropdown"]',
  '.shadow-ui-popover',
].join(',');

const OCCLUDER_MUTATION_THROTTLE_MS = 80;

const MODAL_SELECTOR = '[role="dialog"],[aria-modal="true"],[data-testid*="modal"]';
const IGNORED_MUTATION_ANCESTOR_SELECTOR = [
  '[data-testid="status-bar"]',
  '[data-chrome-bar="status"]',
  '[data-testid="native-gpu-perf-hud"]',
  '[data-testid="canvas-interaction-surface"]',
  '[data-testid="brush-cursor-ring"]',
  '[data-testid="canvas-artboard"]',
].join(',');

function isElementNode(node: Node | null | undefined): node is Element {
  return Boolean(node && node.nodeType === 1);
}

function getAttrSafe(el: Element, name: string): string | null {
  return typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
}

function isIgnoredMutationTarget(node: Node | null | undefined): boolean {
  if (!isElementNode(node)) return false;
  if (typeof node.closest === 'function') {
    return Boolean(node.closest(IGNORED_MUTATION_ANCESTOR_SELECTOR));
  }
  let cur: Node | null = node;
  while (isElementNode(cur)) {
    const tid = getAttrSafe(cur, 'data-testid');
    if (
      tid === 'status-bar' ||
      tid === 'native-gpu-perf-hud' ||
      tid === 'canvas-interaction-surface' ||
      tid === 'brush-cursor-ring' ||
      tid === 'canvas-artboard' ||
      getAttrSafe(cur, 'data-chrome-bar') === 'status'
    ) {
      return true;
    }
    cur = cur.parentNode;
  }
  return false;
}

function matchesModalElement(el: Element): boolean {
  if (typeof el.matches === 'function') {
    try {
      if (el.matches(MODAL_SELECTOR)) return true;
    } catch {
      // Fall through to attribute check
    }
  }
  const role = getAttrSafe(el, 'role');
  const ariaModal = getAttrSafe(el, 'aria-modal');
  const tid = getAttrSafe(el, 'data-testid') || '';
  return role === 'dialog' || ariaModal === 'true' || tid.includes('modal');
}

function matchesOccluderElement(el: Element): boolean {
  if (typeof el.matches === 'function') {
    try {
      if (el.matches(OCCLUDER_SELECTOR)) return true;
    } catch {
      // Fall through to attribute check
    }
  }
  if (
    getAttrSafe(el, 'data-native-occluder') === 'true' ||
    getAttrSafe(el, 'data-chrome-floating') === 'true' ||
    getAttrSafe(el, 'aria-modal') === 'true'
  ) {
    return true;
  }
  const role = getAttrSafe(el, 'role');
  if (role === 'dialog' || role === 'menu' || role === 'listbox') return true;
  const tid = getAttrSafe(el, 'data-testid') || '';
  if (
    tid === 'floating-brush-pill' ||
    tid === 'quick-brush-panel' ||
    tid === 'collab-room-overlay' ||
    tid === 'collab-follow-banner' ||
    tid.startsWith('focus-hud') ||
    FOCUS_HUD_TESTIDS.has(tid) ||
    tid.includes('popover') ||
    tid.includes('modal') ||
    tid.includes('context-menu') ||
    tid.includes('dropdown')
  ) {
    return true;
  }
  return false;
}

function hasOccluderAncestor(el: Element): boolean {
  if (typeof el.closest === 'function') {
    try {
      return Boolean(el.closest(OCCLUDER_SELECTOR));
    } catch {
      // Fall through
    }
  }
  let cur: Node | null = el;
  while (isElementNode(cur)) {
    if (matchesOccluderElement(cur)) return true;
    cur = cur.parentNode;
  }
  return false;
}

function nodeContainsOccluder(node: Node): { occluder: boolean; modal: boolean } {
  if (!isElementNode(node)) return { occluder: false, modal: false };
  const directModal = matchesModalElement(node);
  if (directModal) return { occluder: true, modal: true };
  const directOccluder = matchesOccluderElement(node);
  if (typeof node.querySelector === 'function') {
    try {
      if (node.querySelector(MODAL_SELECTOR)) return { occluder: true, modal: true };
      if (directOccluder || node.querySelector(OCCLUDER_SELECTOR)) {
        return { occluder: true, modal: false };
      }
    } catch {
      // Fall through
    }
  }
  return { occluder: directOccluder, modal: false };
}

/**
 * Filters `document.body` MutationRecords so high-frequency DOM writes (StatusBar 30 Hz
 * pressure bar, cursor ring, artboard transforms, perf HUD) NEVER trigger `querySelectorAll`
 * + `getComputedStyle` + `getBoundingClientRect` forced reflows.
 */
export function classifyOccluderMutations(
  records?: ReadonlyArray<MutationRecord>
): { shouldScan: boolean; isModalEvent: boolean } {
  if (!records || records.length === 0) {
    return { shouldScan: true, isModalEvent: false };
  }
  let shouldScan = false;
  let isModalEvent = false;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.type === 'attributes') {
      if (rec.attributeName === 'style') continue;
      if (isIgnoredMutationTarget(rec.target)) continue;
      if (rec.attributeName === 'aria-modal') {
        shouldScan = true;
        isModalEvent = true;
        break;
      }
      if (
        rec.attributeName === 'data-native-occluder' ||
        rec.attributeName === 'data-chrome-floating'
      ) {
        shouldScan = true;
        continue;
      }
      if (isElementNode(rec.target) && hasOccluderAncestor(rec.target)) {
        shouldScan = true;
        if (matchesModalElement(rec.target)) {
          isModalEvent = true;
          break;
        }
      }
    } else if (rec.type === 'childList') {
      if (isIgnoredMutationTarget(rec.target)) continue;
      const checkList = (nodes: NodeList | undefined) => {
        if (!nodes) return;
        for (let j = 0; j < nodes.length; j++) {
          const res = nodeContainsOccluder(nodes[j]);
          if (res.occluder) shouldScan = true;
          if (res.modal) {
            isModalEvent = true;
            return;
          }
        }
      };
      checkList(rec.addedNodes);
      if (isModalEvent) break;
      checkList(rec.removedNodes);
      if (isModalEvent) break;
      if (!shouldScan && isElementNode(rec.target) && hasOccluderAncestor(rec.target)) {
        shouldScan = true;
      }
    }
  }
  return { shouldScan, isModalEvent };
}

const PHYS_EDGE_EPS = 1e-3;

/**
 * Converts a CSS DOMRect into integer physical pixel bounds with outward epsilon-guarded
 * floor/ceil rounding so fractional DPR (`1.25`, `1.5`) and WebView zoom (`0.85..1.25`)
 * never leave 1px transparent cutout border seams while preserving exact integer bounds.
 */
export function computePhysicalPixelRect(
  rect: { left: number; top: number; right: number; bottom: number },
  dpr: number
): { xPx: number; yPx: number; widthPx: number; heightPx: number } {
  const safeDpr = Number.isFinite(dpr) && dpr > 0.05 ? dpr : 1;
  const xPx = Math.max(0, Math.floor(rect.left * safeDpr + PHYS_EDGE_EPS));
  const yPx = Math.max(0, Math.floor(rect.top * safeDpr + PHYS_EDGE_EPS));
  const rightPx = Math.max(xPx, Math.ceil(rect.right * safeDpr - PHYS_EDGE_EPS));
  const bottomPx = Math.max(yPx, Math.ceil(rect.bottom * safeDpr - PHYS_EDGE_EPS));
  return {
    xPx,
    yPx,
    widthPx: Math.max(0, rightPx - xPx),
    heightPx: Math.max(0, bottomPx - yPx),
  };
}

const NON_TEXT_INPUT_TYPES = new Set([
  'range',
  'checkbox',
  'radio',
  'color',
  'button',
  'submit',
  'reset',
  'file',
  'image',
]);

/**
 * Returns `true` ONLY when `el` is an actively editable free-text control (matching
 * `GlobalShortcutListener.tsx`'s `NON_TEXT_INPUT_TYPES`). Excludes sliders, checkboxes,
 * radios, buttons, color pickers, and `<select>` dropdowns so focusing UI controls never
 * sets `text_input_focused = true` in Rust or traps Space-pan / wheel zoom.
 */
export function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (Boolean((el as HTMLElement).isContentEditable)) return true;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const propType = (el as HTMLInputElement).type;
    const attrType = typeof el.getAttribute === 'function' ? el.getAttribute('type') : null;
    const inputType = ((typeof propType === 'string' && propType) || attrType || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  return false;
}

const MAX_DATA_URL_HASH_CACHE = 128;
const dataUrlHashCache = new Map<string, string>();

function cachedFnv1aHashHex(dataUrl: string | undefined): string {
  if (!dataUrl) return '';
  const hit = dataUrlHashCache.get(dataUrl);
  if (hit !== undefined) {
    dataUrlHashCache.delete(dataUrl);
    dataUrlHashCache.set(dataUrl, hit);
    return hit;
  }
  const h = fnv1aHashHex(dataUrl);
  while (dataUrlHashCache.size >= MAX_DATA_URL_HASH_CACHE) {
    const oldest = dataUrlHashCache.keys().next().value;
    if (oldest === undefined) break;
    dataUrlHashCache.delete(oldest);
  }
  dataUrlHashCache.set(dataUrl, h);
  return h;
}

/**
 * Computes a collision-free content-hashed sync signature for the active native brush config.
 * Uses full `fnv1aHashHex` (LRU-cached by string value) for custom tips/sub-tips/paper textures
 * (never `.slice(0, 64)` which collides on identical PNG headers) and includes every
 * `dualBrushConfig` sensor & dynamics key.
 */
export function computeNativeBrushSyncSignature(
  tool: ToolType,
  brushSettings: BrushSettings,
  primaryColor: string,
  secondaryColor: string,
  isBgLayer: boolean
): string {
  const dualCfg = brushSettings.dualBrushConfig as
    | (NonNullable<BrushSettings['dualBrushConfig']> & {
        rotationRandomScale?: number;
        adjustDensityByGap?: boolean;
        ribbonRepeatMode?: string;
        sizeSensor?: unknown;
        densitySensor?: unknown;
        thicknessSensor?: unknown;
        intervalSensor?: unknown;
        dynamics?: unknown;
      })
    | undefined;
  const bsExt = brushSettings as BrushSettings & {
    dualFlipH?: unknown;
    dualFlipV?: unknown;
    dualThicknessVertical?: unknown;
    dualSubTipOrder?: unknown;
    dualSpray?: unknown;
    dualAngleSensor?: unknown;
  };
  try {
    return JSON.stringify([
      tool,
      primaryColor,
      secondaryColor,
      brushSettings.size,
      brushSettings.minSizeFactor,
      brushSettings.opacity,
      brushSettings.flow,
      brushSettings.brushDensity,
      brushSettings.adjustDensityByGap,
      brushSettings.cspRules,
      brushSettings.hardness,
      brushSettings.antiAlias,
      brushSettings.spacing,
      brushSettings.stabilization,
      brushSettings.sharpCorners,
      brushSettings.postCorrection,
      brushSettings.simplifyTolerance,
      brushSettings.smoothing,
      brushSettings.usePressure,
      brushSettings.useTilt,
      brushSettings.tiltScale,
      brushSettings.pressureCurveGamma,
      brushSettings.pressureCurve,
      brushSettings.pressureSmoothing,
      brushSettings.pressureInputMin,
      brushSettings.pressureInputMax,
      brushSettings.ignoreGlobalPressureCurve,
      brushSettings.isTransparentInk,
      isBgLayer,
      cachedFnv1aHashHex(brushSettings.customTipDataUrl),
      brushSettings.subTips?.map(
        (t) => `${t.width}x${t.height}:${cachedFnv1aHashHex(t.dataUrl)}`
      ),
      brushSettings.subTipOrder,
      brushSettings.isColorTip,
      brushSettings.isDualToneTip,
      brushSettings.thickness,
      brushSettings.thicknessVertical,
      brushSettings.customTipAngle,
      brushSettings.customTipAngleDynamics,
      brushSettings.customTipRotationRandomScale,
      brushSettings.flipH,
      brushSettings.flipV,
      brushSettings.blendTipsMode,
      brushSettings.brushCombineMode,
      cachedFnv1aHashHex(brushSettings.paperTexture),
      brushSettings.surfaceTextureId,
      brushSettings.grain,
      brushSettings.textureDensity,
      brushSettings.paperTextureMode,
      brushSettings.grainMappingMode,
      brushSettings.paperTextureScale,
      brushSettings.paperTextureRotate,
      brushSettings.paperTextureOffsetX,
      brushSettings.paperTextureOffsetY,
      brushSettings.paperTextureBrightness,
      brushSettings.paperTextureContrast,
      brushSettings.paperTextureInverted,
      brushSettings.paperTextureApplyEachPlot,
      brushSettings.paperTextureEmphasizeDensity,
      brushSettings.wetEdge,
      brushSettings.wetEdgeRadius,
      brushSettings.wetEdgeAlphaPower,
      brushSettings.wetEdgeValuePower,
      brushSettings.sizeSensor,
      brushSettings.opacitySensor,
      brushSettings.densitySensor,
      brushSettings.thicknessSensor,
      brushSettings.intervalSensor,
      brushSettings.textureDensitySensor,
      brushSettings.angleSensor,
      brushSettings.dynamics,
      brushSettings.spray,
      brushSettings.taper,
      brushSettings.dualBrush,
      dualCfg?.enabled,
      dualCfg?.compositeMode,
      dualCfg?.size,
      dualCfg?.sizeRatio,
      dualCfg?.linkSizeWithMain,
      dualCfg?.spacing,
      dualCfg?.scatter,
      dualCfg?.thickness,
      dualCfg?.thicknessVertical,
      dualCfg?.angle,
      dualCfg?.angleDynamics,
      dualCfg?.angleSensor,
      dualCfg?.rotationRandomScale,
      dualCfg?.flipH,
      dualCfg?.flipV,
      dualCfg?.hardness,
      dualCfg?.density,
      dualCfg?.adjustDensityByGap,
      cachedFnv1aHashHex(dualCfg?.tipDataUrl),
      dualCfg?.subTips?.map(
        (t) => `${t.width}x${t.height}:${cachedFnv1aHashHex(t.dataUrl)}`
      ),
      dualCfg?.subTipOrder,
      dualCfg?.spray,
      dualCfg?.sizeSensor,
      dualCfg?.densitySensor,
      dualCfg?.thicknessSensor,
      dualCfg?.intervalSensor,
      dualCfg?.dynamics,
      dualCfg?.isRibbon,
      dualCfg?.ribbonRepeatMode,
      dualCfg?.blendColor,
      dualCfg?.antiAlias,
      dualCfg?.blendTipsMode,
      dualCfg?.isColorTip,
      dualCfg?.isDualToneTip,
      dualCfg?.paper,
      cachedFnv1aHashHex(dualCfg?.paperTexture),
      brushSettings.dualScale,
      cachedFnv1aHashHex(brushSettings.dualTipDataUrl),
      brushSettings.dualSubTips?.map(
        (t) => `${t.width}x${t.height}:${cachedFnv1aHashHex(t.dataUrl)}`
      ),
      bsExt.dualFlipH,
      bsExt.dualFlipV,
      bsExt.dualThicknessVertical,
      bsExt.dualSubTipOrder,
      bsExt.dualSpray,
      bsExt.dualAngleSensor,
      // Phase 5: Natural Paint, Pigment Mixing, Bristle Ribbon, Continuous Ribbon & Impasto
      brushSettings.preset,
      brushSettings.brushName,
      brushSettings.renderMode,
      brushSettings.isRibbon,
      brushSettings.ribbonRepeatMode,
      brushSettings.colorMixing,
      brushSettings.perceptualMixing,
      brushSettings.amountOfPaint,
      brushSettings.densityOfPaint,
      brushSettings.colorStretch,
      brushSettings.mixGroundColor,
      brushSettings.useBlur,
      brushSettings.blurStrength,
      brushSettings.mixingMode,
      brushSettings.amountOfPaintSensor,
      brushSettings.densityOfPaintSensor,
      brushSettings.colorStretchSensor,
      brushSettings.bristleSplaySensor,
      brushSettings.paintLoadSensor,
      brushSettings.grainPenetrationSensor,
      brushSettings.dualSurfaceTextureId,
      brushSettings.dualGrainDepth,
      brushSettings.bristle,
      brushSettings.naturalPaint,
      brushSettings.impasto,
    ]);
  } catch {
    return `${Date.now()}`;
  }
}

export function useNativeEngineViewport({
  viewportRef,
  navigation,
  dimensions,
  showCheckerboard,
  hasOpenDocument,
  tool,
  brushSettings,
  primaryColor,
  activeLayer,
  isMaskMode = false,
  isSquare,
  thicknessRatio,
  thicknessVertical,
  tipAngleDeg,
  isResizingBrush,
  isSpaceDown,
  isPanning,
  isRotating,
  isZoomDragging,
  isRotateModifier,
  pan,
  zoom,
  rotation,
  flipX,
  flipY,
}: UseNativeEngineViewportParams) {
  const [nativeActive, setNativeActive] = useState<boolean>(() => isNativeCanvasActive());
  const [textInputFocused, setTextInputFocused] = useState<boolean>(false);
  const [workspaceInteracting, setWorkspaceInteracting] = useState<boolean>(false);
  const [hasDomModal, setHasDomModal] = useState<boolean>(false);

  const appView = useUiStore((s) => s.appView);
  const interfaceScale = useUiStore(
    (s) => s.appSettings.interfaceScale ?? DEFAULT_INTERFACE_SCALE
  );
  const themePreset = useUiStore((s) => s.appSettings.themePreset);
  const appearance = useUiStore((s) => s.appSettings.appearance);
  const modifierKeys = useUiStore((s) => s.appSettings.modifierKeys);
  const isResizeCanvasModalOpen = useUiStore((s) => s.isResizeCanvasModalOpen);
  // The pointer moves the camera frame or a layer instead of drawing
  const isMovingCamera = useAnimationCameraStore((s) => s.isSelected && !s.isLookingThrough);
  const isMovingLayer = useLayerMotionStore((s) => s.selectedLayerId !== null);
  const isEditingMovement = isMovingCamera || isMovingLayer;
  const wheelModeRaw = modifierKeys?.mouseWheel ?? 'zoom';
  const globalPressureCurve = useUiStore((s) => s.appSettings.pressureCurve);
  const isUpdaterModalOpen = useUpdaterStore((s) => s.isModalOpen);
  const isUiModalOpen = useUiStore(
    (s) =>
      selectIsAnyModalOpen(s) ||
      s.isBrushStudioModalOpen ||
      s.isAppearanceStudioOpen ||
      s.is3DLayerOpen
  );
  const isModalOpen = isUiModalOpen || isUpdaterModalOpen || hasDomModal;
  const isWorkspaceVisible = hasOpenDocument && appView === 'workspace';
  const secondaryColor = useToolStore((s) => s.secondaryColor);
  const straightRuler = useDocumentStore((s) => s.straightRuler);
  const perspectiveRuler = useDocumentStore((s) => s.perspectiveRuler);
  const openPopover = useWorkspaceStore((s) => s.openPopover);
  const floatingPanelsCount = useWorkspaceStore((s) => s.layout.floatingPanels?.length ?? 0);
  const palettesHidden = useWorkspaceStore((s) => s.palettesHidden);
  const quickBrushPanelPosSig = useWorkspaceStore((s) => {
    const qbp = s.quickBrushPanel;
    if (!qbp) return '';
    return `${qbp.visible ? 1 : 0}|${qbp.orientation}|${qbp.position?.x ?? 'auto'},${qbp.position?.y ?? 'auto'}`;
  });
  const focusHudPosSig = useWorkspaceStore((s) => {
    const fh = s.focusHud;
    if (!fh) return '';
    const p = fh.hudPositions ?? {};
    return [
      fh.showToolRail ? 1 : 0,
      fh.showBrushSlidersHud ? 1 : 0,
      fh.showQuickActionDock ? 1 : 0,
      fh.showFloatingColorWheel ? 1 : 0,
      fh.keepQuickBrushPanel ? 1 : 0,
      `${p.toolRail?.x ?? ''},${p.toolRail?.y ?? ''}`,
      `${p.brushSliders?.x ?? ''},${p.brushSliders?.y ?? ''}`,
      `${p.quickActionDock?.x ?? ''},${p.quickActionDock?.y ?? ''}`,
      `${p.colorWheel?.x ?? ''},${p.colorWheel?.y ?? ''}`,
    ].join('|');
  });

  const nativeActiveRef = useRef(nativeActive);
  nativeActiveRef.current = nativeActive;
  const applyingNativeCameraRef = useRef(false);
  const scheduleOccluderSyncRef = useRef<(() => void) | null>(null);
  const forceResyncWithSettleRef = useRef<(() => void) | null>(null);
  const lastViewportSigRef = useRef<string>('');
  const lastOccludedSigRef = useRef<string>('');
  const lastBrushSyncSigRef = useRef<string>('');
  const lastRulerSyncSigRef = useRef<string>('');
  const lastPressureCurveSigRef = useRef<string>('');

  const nativeStrokeOwned =
    nativeActive &&
    isWorkspaceVisible &&
    canNativeEngineHandleBrush(tool, brushSettings, activeLayer, isMaskMode);

  // Detect native Windows DX12 DirectComposition engine once on desktop
  useEffect(() => {
    let mounted = true;
    const unsub = subscribeNativeCanvasActive((active) => {
      if (mounted) setNativeActive(active);
    });
    void initNativeEngineBridge().then((active) => {
      if (mounted) {
        setNativeActive(active);
      }
    });
    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  // Toggle transparent WebView2 cutout attribute on :root strictly while workspace document is visible
  useEffect(() => {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const root = document.documentElement;
    if (nativeActive && isWorkspaceVisible) {
      if (typeof root.setAttribute === 'function') {
        root.setAttribute('data-native-canvas', 'true');
      } else if (root.dataset) {
        root.dataset.nativeCanvas = 'true';
      }
    } else if (typeof root.removeAttribute === 'function') {
      root.removeAttribute('data-native-canvas');
    } else if (root.dataset) {
      delete root.dataset.nativeCanvas;
    }
    return () => {
      if (typeof document !== 'undefined' && document.documentElement) {
        const el = document.documentElement;
        if (typeof el.removeAttribute === 'function') {
          el.removeAttribute('data-native-canvas');
        } else if (el.dataset) {
          delete el.dataset.nativeCanvas;
        }
      }
    };
  }, [nativeActive, isWorkspaceVisible]);

  // Hide DirectComposition visual whenever appView !== 'workspace' or !hasOpenDocument
  useEffect(() => {
    if (!nativeActive || isWorkspaceVisible) return;
    lastViewportSigRef.current = '';
    lastOccludedSigRef.current = '';
    void setNativeViewport({
      xPx: 0,
      yPx: 0,
      widthPx: 0,
      heightPx: 0,
      dpr: getEffectivePhysicalDpr(),
      visible: false,
    });
  }, [nativeActive, isWorkspaceVisible]);

  // Always hide DirectComposition visual when CanvasArea unmounts (e.g. switching to WelcomeScreen)
  useEffect(() => {
    return () => {
      if (!nativeActiveRef.current) return;
      lastViewportSigRef.current = '';
      lastOccludedSigRef.current = '';
      void setNativeViewport({
        xPx: 0,
        yPx: 0,
        widthPx: 0,
        heightPx: 0,
        dpr: getEffectivePhysicalDpr(),
        visible: false,
      });
    };
  }, []);

  // Track text-input focus and workspace splitter/drag guard on document
  useEffect(() => {
    if (!nativeActive || typeof document === 'undefined') return;
    const syncFocus = () => setTextInputFocused(isEditableElement(document.activeElement));
    syncFocus();
    document.addEventListener('focusin', syncFocus, true);
    document.addEventListener('focusout', syncFocus, true);

    const root = document.documentElement;
    const syncWorkspace = () => {
      setWorkspaceInteracting(root.getAttribute('data-workspace-interacting') === 'true');
    };
    syncWorkspace();
    const attrObserver = new MutationObserver(syncWorkspace);
    attrObserver.observe(root, {
      attributes: true,
      attributeFilter: ['data-workspace-interacting'],
    });

    return () => {
      document.removeEventListener('focusin', syncFocus, true);
      document.removeEventListener('focusout', syncFocus, true);
      attrObserver.disconnect();
    };
  }, [nativeActive]);

  // Observe canvas viewport physical bounds (ResizeObserver + DPR + interfaceScale + WM_DPICHANGED + layout)
  // AND occluded UI rects (modals, popovers, dropdowns, context menus, FloatingBrushPill, floating docks)
  useEffect(() => {
    if (!nativeActive || !isWorkspaceVisible) {
      setHasDomModal(false);
      return;
    }
    const viewport = viewportRef.current;
    if (!viewport || typeof window === 'undefined') return;

    let rafId: number | null = null;
    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    let lastOccluderScanMs = 0;
    let deferredAfterDrawing = false;
    let dprMql: MediaQueryList | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const observedOccluderEls = new Set<Element>();
    const observedAttrEls = new Set<Element>();

    let ro: ResizeObserver | null = null;
    let occluderAttrObserver: MutationObserver | null = null;

    const syncObservedOccluders = (discovered: Element[]) => {
      const nextSet = new Set<Element>(discovered);
      // Unobserve removed occluders from ResizeObserver
      if (ro && typeof ro.unobserve === 'function') {
        for (const prev of observedOccluderEls) {
          if (!nextSet.has(prev)) {
            try {
              ro.unobserve(prev);
            } catch {
              // Ignore
            }
            observedOccluderEls.delete(prev);
          }
        }
      }
      // Observe newly added occluders with ResizeObserver
      if (ro) {
        for (const el of nextSet) {
          if (el !== viewport && el !== document.body && !observedOccluderEls.has(el)) {
            try {
              ro.observe(el);
              observedOccluderEls.add(el);
            } catch {
              // Ignore
            }
          }
        }
      }
      // Observe style/class position updates directly on floating `[data-native-occluder="true"]`
      // elements ONLY (never on document.body, so StatusBar 30Hz bars cause zero reflows).
      if (occluderAttrObserver) {
        let attrSetChanged = false;
        const nextAttrEls: Element[] = [];
        for (const el of nextSet) {
          if (
            el !== viewport &&
            el !== document.body &&
            !isIgnoredMutationTarget(el) &&
            (getAttrSafe(el, 'data-native-occluder') === 'true' ||
              FOCUS_HUD_TESTIDS.has(getAttrSafe(el, 'data-testid') || ''))
          ) {
            nextAttrEls.push(el);
            if (!observedAttrEls.has(el)) attrSetChanged = true;
          }
        }
        if (nextAttrEls.length !== observedAttrEls.size) attrSetChanged = true;
        if (attrSetChanged) {
          occluderAttrObserver.disconnect();
          observedAttrEls.clear();
          for (const el of nextAttrEls) {
            try {
              occluderAttrObserver.observe(el, {
                attributes: true,
                attributeFilter: ['style', 'class'],
              });
              observedAttrEls.add(el);
            } catch {
              // Ignore
            }
          }
        }
      }
    };

    const pushViewportAndOccluders = () => {
      rafId = null;
      lastOccluderScanMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const vp = viewportRef.current;
      if (!vp) return;

      const dpr = getEffectivePhysicalDpr();
      const rect = vp.getBoundingClientRect();
      const { xPx: leftPx, yPx: topPx, widthPx, heightPx } = computePhysicalPixelRect(rect, dpr);
      const visible = widthPx > 0 && heightPx > 0;

      const vpSig = `${leftPx},${topPx},${widthPx},${heightPx},${dpr.toFixed(4)},${visible ? 1 : 0}`;
      if (vpSig !== lastViewportSigRef.current) {
        lastViewportSigRef.current = vpSig;
        void setNativeViewport({
          xPx: leftPx,
          yPx: topPx,
          widthPx,
          heightPx,
          dpr,
          visible,
        });
      }

      // Compute physical-pixel UI occlusion rects overlapping the canvas viewport
      const occluded: NativeUiRect[] = [];
      const discoveredOccluders: Element[] = [];
      let occSig = '';
      let detectedDomModal = false;
      if (visible) {
        const nodes = document.querySelectorAll(OCCLUDER_SELECTOR);
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i] as HTMLElement;
          if (!el || el === vp) continue;
          discoveredOccluders.push(el);
          const style = window.getComputedStyle(el);
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.pointerEvents === 'none' ||
            parseFloat(style.opacity || '1') <= 0.01
          ) {
            continue;
          }
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          if (el.getAttribute('aria-modal') === 'true') {
            detectedDomModal = true;
          }
          // Only include elements that overlap the viewport bounds
          if (
            r.right <= rect.left ||
            r.left >= rect.right ||
            r.bottom <= rect.top ||
            r.top >= rect.bottom
          ) {
            continue;
          }
          const { xPx: x, yPx: y, widthPx: w, heightPx: h } = computePhysicalPixelRect(r, dpr);
          if (w > 0 && h > 0) {
            occluded.push({ x, y, width: w, height: h });
            occSig += `${x},${y},${w},${h};`;
          }
        }
      }
      syncObservedOccluders(discoveredOccluders);
      setHasDomModal((prev) => (prev === detectedDomModal ? prev : detectedDomModal));

      if (occSig !== lastOccludedSigRef.current) {
        lastOccludedSigRef.current = occSig;
        void setNativeOccludedRects(occluded);
      }
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(pushViewportAndOccluders);
    };
    scheduleOccluderSyncRef.current = scheduleSync;

    ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;
    occluderAttrObserver =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(scheduleSync) : null;

    const scheduleThrottledOccluderSync = (isModalEvent: boolean) => {
      // Skip routine occluder rescans during active strokes unless a modal opens
      if (recoveryService.getIsDrawingActive() && !isModalEvent) {
        deferredAfterDrawing = true;
        return;
      }
      if (isModalEvent) {
        if (throttleTimer !== null) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        scheduleSync();
        return;
      }
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const elapsed = now - lastOccluderScanMs;
      if (elapsed >= OCCLUDER_MUTATION_THROTTLE_MS) {
        if (throttleTimer !== null) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        scheduleSync();
        return;
      }
      if (throttleTimer === null) {
        throttleTimer = setTimeout(() => {
          throttleTimer = null;
          if (recoveryService.getIsDrawingActive()) {
            deferredAfterDrawing = true;
            return;
          }
          scheduleSync();
        }, Math.max(16, OCCLUDER_MUTATION_THROTTLE_MS - elapsed));
      }
    };

    const forceResyncWithSettle = () => {
      lastViewportSigRef.current = '';
      lastOccludedSigRef.current = '';
      scheduleSync();
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        lastViewportSigRef.current = '';
        lastOccludedSigRef.current = '';
        scheduleSync();
      }, 60);
    };
    forceResyncWithSettleRef.current = forceResyncWithSettle;

    const handleDprChange = () => {
      forceResyncWithSettle();
      attachDprListener();
    };

    const attachDprListener = () => {
      if (dprMql) {
        dprMql.removeEventListener?.('change', handleDprChange);
        dprMql = null;
      }
      if (typeof window.matchMedia === 'function') {
        const cur = window.devicePixelRatio || 1;
        dprMql = window.matchMedia(`(resolution: ${cur}dppx)`);
        dprMql.addEventListener?.('change', handleDprChange);
      }
    };

    pushViewportAndOccluders();
    attachDprListener();

    ro?.observe(viewport);
    if (document.body) {
      ro?.observe(document.body);
    }

    const mo = new MutationObserver((records) => {
      const { shouldScan, isModalEvent } = classifyOccluderMutations(records);
      if (!shouldScan) return;
      scheduleThrottledOccluderSync(isModalEvent);
    });
    // Do NOT observe `style` mutations across `document.body` — StatusBar 30 Hz pressure bars,
    // cursor rings, and artboard pan/zoom transforms would otherwise cause 30–60 Hz forced reflows!
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'class',
        'role',
        'aria-modal',
        'data-native-occluder',
        'data-chrome-floating',
      ],
    });

    const handleOccludersDirty = () => {
      scheduleSync();
    };

    const unsubDrawing = recoveryService.subscribeDrawingActive((active) => {
      if (!active && deferredAfterDrawing) {
        deferredAfterDrawing = false;
        scheduleSync();
      }
    });
    const unsubInvalidated = subscribeNativeViewportInvalidated(forceResyncWithSettle);
    window.addEventListener('resize', scheduleSync);
    window.addEventListener(INTERFACE_SCALE_APPLIED_EVENT, forceResyncWithSettle);
    window.addEventListener(OCCLUDERS_DIRTY_EVENT, handleOccludersDirty);
    window.visualViewport?.addEventListener('resize', scheduleSync);

    return () => {
      scheduleOccluderSyncRef.current = null;
      forceResyncWithSettleRef.current = null;
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (throttleTimer !== null) clearTimeout(throttleTimer);
      if (settleTimer !== null) clearTimeout(settleTimer);
      dprMql?.removeEventListener?.('change', handleDprChange);
      ro?.disconnect();
      occluderAttrObserver?.disconnect();
      observedOccluderEls.clear();
      observedAttrEls.clear();
      mo.disconnect();
      unsubDrawing();
      unsubInvalidated();
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener(INTERFACE_SCALE_APPLIED_EVENT, forceResyncWithSettle);
      window.removeEventListener(OCCLUDERS_DIRTY_EVENT, handleOccludersDirty);
      window.visualViewport?.removeEventListener('resize', scheduleSync);
    };
  }, [nativeActive, isWorkspaceVisible, viewportRef]);

  // Re-sync viewport & occluders after async Tauri setZoom() settles ONLY when interfaceScale changes
  const prevInterfaceScaleRef = useRef<number>(interfaceScale);
  useEffect(() => {
    if (prevInterfaceScaleRef.current === interfaceScale) return;
    prevInterfaceScaleRef.current = interfaceScale;
    if (!nativeActive || !isWorkspaceVisible) return;
    const scaleTimer = setTimeout(() => {
      forceResyncWithSettleRef.current?.();
    }, 80);
    return () => clearTimeout(scaleTimer);
  }, [nativeActive, isWorkspaceVisible, interfaceScale]);

  // Re-scan occluder rects (and deduplicated viewport bounds) when dock/popover/modal chrome changes,
  // without tearing down observers or forcing viewport signature resets.
  // Intentionally excludes `workspaceInteracting` so slider/color drags never trigger spurious
  // setNativeViewport IPC storms or DirectComposition commits.
  const openPopoverSig = openPopover ? `${openPopover.colId}:${openPopover.panelId}` : '';
  const prevChromeSyncSigRef = useRef<string>(
    `${palettesHidden ? 1 : 0}|${floatingPanelsCount}|${openPopoverSig}|${isUiModalOpen ? 1 : 0}|${isUpdaterModalOpen ? 1 : 0}`
  );
  useEffect(() => {
    const sig = `${palettesHidden ? 1 : 0}|${floatingPanelsCount}|${openPopoverSig}|${isUiModalOpen ? 1 : 0}|${isUpdaterModalOpen ? 1 : 0}`;
    if (sig === prevChromeSyncSigRef.current) return;
    prevChromeSyncSigRef.current = sig;
    if (!nativeActive || !isWorkspaceVisible) return;
    scheduleOccluderSyncRef.current?.();
  }, [
    nativeActive,
    isWorkspaceVisible,
    palettesHidden,
    floatingPanelsCount,
    openPopoverSig,
    isUiModalOpen,
    isUpdaterModalOpen,
  ]);

  // Trigger an rAF-coalesced occluder resync whenever QuickBrushPanel or Focus HUD positions change
  const prevFloatingHudPosRef = useRef<string>(`${quickBrushPanelPosSig}::${focusHudPosSig}`);
  useEffect(() => {
    const combined = `${quickBrushPanelPosSig}::${focusHudPosSig}`;
    if (combined === prevFloatingHudPosRef.current) return;
    prevFloatingHudPosRef.current = combined;
    if (!nativeActive || !isWorkspaceVisible) return;
    scheduleOccluderSyncRef.current?.();
  }, [nativeActive, isWorkspaceVisible, quickBrushPanelPosSig, focusHudPosSig]);

  // Sync document size
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) return;
    void setNativeDocument(dimensions.width, dimensions.height, showCheckerboard);
  }, [nativeActive, hasOpenDocument, dimensions.width, dimensions.height, showCheckerboard]);

  // Sync canvas matte color & checkerboard setting from CSS theme tokens
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument || typeof window === 'undefined') return;
    const syncAppearance = () => {
      const matteCss = getComputedStyle(document.documentElement).getPropertyValue(
        '--ui-canvas-matte'
      );
      const rgba = parseCssColorToRgba(matteCss, [0.086, 0.086, 0.086, 1.0]);
      void setNativeAppearance(rgba, showCheckerboard);
    };
    const raf = requestAnimationFrame(syncAppearance);
    return () => cancelAnimationFrame(raf);
  }, [nativeActive, hasOpenDocument, themePreset, appearance, showCheckerboard]);

  // Sync full Phase 4 CSP BrushSettings, FG/BG colors & content-hashed tip/paper textures ONLY on change.
  // Skip during interactive Ctrl+Alt+Drag brush resize so 60 Hz size/hardness preview never runs
  // a 90-field JSON.stringify + full NativeBrushConfig IPC; final config syncs once on pointer-up.
  const latestBrushSyncRef = useRef({
    tool,
    brushSettings,
    primaryColor,
    secondaryColor,
    activeLayerId: activeLayer?.id ?? '',
  });
  latestBrushSyncRef.current = {
    tool,
    brushSettings,
    primaryColor,
    secondaryColor,
    activeLayerId: activeLayer?.id ?? '',
  };

  useEffect(() => {
    if (!nativeActive || !hasOpenDocument || isResizingBrush) return;
    const isBgLayer = isBackgroundLayerId(activeLayer?.id ?? '');
    const sig = computeNativeBrushSyncSignature(
      tool,
      brushSettings,
      primaryColor,
      secondaryColor,
      isBgLayer
    );
    if (sig === lastBrushSyncSigRef.current) return;
    lastBrushSyncSigRef.current = sig;

    const isBgEraser = (tool === 'eraser' || Boolean(brushSettings.isTransparentInk)) && isBgLayer;
    void syncNativeFullBrushConfig(tool, brushSettings, primaryColor, secondaryColor, isBgEraser);
  }, [
    nativeActive,
    hasOpenDocument,
    isResizingBrush,
    tool,
    primaryColor,
    secondaryColor,
    brushSettings,
    activeLayer?.id,
  ]);

  // Sync non-destructive layer mask painting mode into native Rust engine
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) return;
    void setNativeMaskMode(Boolean(isMaskMode));
  }, [nativeActive, hasOpenDocument, isMaskMode]);

  // Sync global pressure curve ONLY when changed
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) return;
    const sig = JSON.stringify(globalPressureCurve ?? null);
    if (sig === lastPressureCurveSigRef.current) return;
    lastPressureCurveSigRef.current = sig;
    void setNativePressureCurve(globalPressureCurve);
  }, [nativeActive, hasOpenDocument, globalPressureCurve]);

  // Wave 3 Pro Engine Controls: Symmetry Ruler, Stabilizer Mode (Pull-String / CSP EMA), & GPU Cursor Pro Options
  const docDimsRef = useRef<{ width: number; height: number }>({
    width: dimensions.width,
    height: dimensions.height,
  });
  docDimsRef.current = { width: dimensions.width, height: dimensions.height };

  const symmetryPrefRef = useRef<NativeSymmetryRulerConfig | null>(null);
  const stabilizerModeRef = useRef<NativeStabilizerModeConfig | null>(null);
  const cursorProRef = useRef<NativeCursorProOptions | null>(null);
  const lastSymmetryDimsSigRef = useRef<string>('');

  const readLatestWave3Prefs = useCallback(() => {
    const hasStorageKey = (key: string): boolean => {
      try {
        return typeof localStorage !== 'undefined' && localStorage.getItem(key) !== null;
      } catch {
        return false;
      }
    };
    if (!symmetryPrefRef.current || hasStorageKey(SYMMETRY_RULER_STORAGE_KEY)) {
      symmetryPrefRef.current = loadSymmetryRulerPref();
    }
    if (!stabilizerModeRef.current || hasStorageKey(STABILIZER_MODE_STORAGE_KEY)) {
      stabilizerModeRef.current = loadStabilizerModeConfig();
    }
    if (!cursorProRef.current || hasStorageKey(CURSOR_PRO_OPTIONS_STORAGE_KEY)) {
      cursorProRef.current = loadCursorProOptions();
    }
    return {
      symmetry: symmetryPrefRef.current,
      stabilizer: stabilizerModeRef.current,
      cursorPro: cursorProRef.current,
    };
  }, []);

  // Load persisted Symmetry Ruler, Stabilizer Mode, and GPU Cursor Pro options on engine ready
  // and listen for live studio UI changes via DOM events.
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) return;

    const initial = readLatestWave3Prefs();
    const { width, height } = docDimsRef.current;
    lastSymmetryDimsSigRef.current = `${width}x${height}`;
    void setNativeSymmetryRuler(toDocSpaceSymmetryRuler(initial.symmetry, width, height));
    void setNativeStabilizerMode(initial.stabilizer.mode, initial.stabilizer.pullStringRadiusPx);
    void setNativeCursorProOptions(initial.cursorPro);

    if (typeof window === 'undefined') return;

    const handleSymmetryChange = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      const next =
        detail !== undefined ? sanitizeSymmetryRulerPref(detail) : loadSymmetryRulerPref();
      symmetryPrefRef.current = next;
      const dims = docDimsRef.current;
      void setNativeSymmetryRuler(toDocSpaceSymmetryRuler(next, dims.width, dims.height));
    };

    const handleStabilizerModeChange = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      const next =
        detail !== undefined ? sanitizeStabilizerModeConfig(detail) : loadStabilizerModeConfig();
      stabilizerModeRef.current = next;
      void setNativeStabilizerMode(next.mode, next.pullStringRadiusPx);
    };

    const handleCursorProChange = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      const next =
        detail !== undefined ? sanitizeCursorProOptions(detail) : loadCursorProOptions();
      cursorProRef.current = next;
      void setNativeCursorProOptions(next);
    };

    window.addEventListener(SYMMETRY_RULER_CHANGE_EVENT, handleSymmetryChange);
    window.addEventListener(STABILIZER_MODE_CHANGE_EVENT, handleStabilizerModeChange);
    window.addEventListener(CURSOR_PRO_OPTIONS_CHANGE_EVENT, handleCursorProChange);
    return () => {
      window.removeEventListener(SYMMETRY_RULER_CHANGE_EVENT, handleSymmetryChange);
      window.removeEventListener(STABILIZER_MODE_CHANGE_EVENT, handleStabilizerModeChange);
      window.removeEventListener(CURSOR_PRO_OPTIONS_CHANGE_EVENT, handleCursorProChange);
    };
  }, [nativeActive, hasOpenDocument, readLatestWave3Prefs]);

  // Re-project normalized Symmetry Ruler center [0..1] into document pixels when active doc dimensions change
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) return;
    const dimsSig = `${dimensions.width}x${dimensions.height}`;
    if (dimsSig === lastSymmetryDimsSigRef.current) return;
    lastSymmetryDimsSigRef.current = dimsSig;
    const pref = symmetryPrefRef.current ?? loadSymmetryRulerPref();
    symmetryPrefRef.current = pref;
    void setNativeSymmetryRuler(toDocSpaceSymmetryRuler(pref, dimensions.width, dimensions.height));
  }, [nativeActive, hasOpenDocument, dimensions.width, dimensions.height]);

  // Sync straight ruler & perspective ruler ONLY when changed
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) return;
    const sig = JSON.stringify([straightRuler ?? null, perspectiveRuler ?? null]);
    if (sig === lastRulerSyncSigRef.current) return;
    lastRulerSyncSigRef.current = sig;
    void setNativeRulers(straightRuler, perspectiveRuler);
  }, [nativeActive, hasOpenDocument, straightRuler, perspectiveRuler]);

  // Brush-tip silhouette for the GPU cursor (same tip image & threshold as the DOM outline),
  // so custom-tip brushes show their real shape instead of a plain ellipse.
  const isTipCursorTool = tool === 'brush' || tool === 'decoration' || tool === 'eraser';
  const tipCursorEligible = isTipCursorTool && !brushSettings.isRibbon && !isSquare;
  const cursorTipImage = useMemo(
    () => (tipCursorEligible ? resolveBrushTipImage(brushSettings) : undefined),
    [
      tipCursorEligible,
      brushSettings.preset,
      brushSettings.customTipImage,
      brushSettings.customTipDataUrl,
      brushSettings.subTipImages,
      brushSettings.subTips,
    ]
  );
  const cursorTipDataUrl = useMemo(
    () => (tipCursorEligible ? resolveBrushTipDataUrl(brushSettings) : undefined),
    [
      tipCursorEligible,
      brushSettings.preset,
      brushSettings.customTipDataUrl,
      brushSettings.subTips,
    ]
  );
  const [cursorTipShape, setCursorTipShape] = useState<TipCursorShape | null>(null);
  useEffect(() => {
    let cancelled = false;
    const img = cursorTipImage;
    const fallbackUrl = cursorTipDataUrl;

    const applyImage = (targetImg: HTMLImageElement) => {
      if (!cancelled) {
        setCursorTipShape(getBrushTipCursorShape(targetImg));
      }
    };

    const loadFromDataUrl = (url: string | undefined) => {
      if (!url) {
        if (!cancelled) setCursorTipShape(null);
        return;
      }
      setCursorTipShape(null);
      preloadTipImage(url)
        .then((loadedImg) => {
          applyImage(loadedImg);
        })
        .catch(() => {
          if (!cancelled) setCursorTipShape(null);
        });
    };

    if (img) {
      if (img.complete) {
        if ((img.naturalWidth || img.width) > 0) {
          applyImage(img);
          return () => {
            cancelled = true;
          };
        }
        // Decoded image has zero dimensions (e.g. broken preload): retry via dataUrl if present
        loadFromDataUrl(fallbackUrl);
        return () => {
          cancelled = true;
        };
      }

      setCursorTipShape(null);
      const onLoad = () => applyImage(img);
      const onError = () => loadFromDataUrl(fallbackUrl);
      img.addEventListener('load', onLoad, { once: true });
      img.addEventListener('error', onError, { once: true });
      return () => {
        cancelled = true;
        img.removeEventListener('load', onLoad);
        img.removeEventListener('error', onError);
      };
    }

    if (fallbackUrl) {
      loadFromDataUrl(fallbackUrl);
      return () => {
        cancelled = true;
      };
    }

    setCursorTipShape(null);
    return () => {
      cancelled = true;
    };
  }, [cursorTipImage, cursorTipDataUrl]);

  const lastCursorShapeKeyRef = useRef<string | null | undefined>(undefined);
  const latestCursorTipShapeRef = useRef<TipCursorShape | null>(null);
  latestCursorTipShapeRef.current = cursorTipShape;
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) {
      lastCursorShapeKeyRef.current = undefined;
      return;
    }
    const key = cursorTipShape?.key ?? null;
    if (key === lastCursorShapeKeyRef.current) return;
    lastCursorShapeKeyRef.current = key;
    void setNativeCursorShape(
      cursorTipShape
        ? {
            width: cursorTipShape.width,
            height: cursorTipShape.height,
            sdf: cursorTipShape.sdf,
            contentScale: cursorTipShape.contentScale,
          }
        : null
    );
  }, [nativeActive, hasOpenDocument, cursorTipShape]);

  // Handle DX12 DeviceRecovered: clear JS uploaded-texture hash cache and re-upload active
  // brush tip/sub-tip/dual-tip/paper textures and cursor silhouette onto the fresh GPU device.
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) return;
    const handleDeviceRecovered = () => {
      clearUploadedBrushTextureCache();
      lastBrushSyncSigRef.current = '';
      lastCursorShapeKeyRef.current = undefined;

      // Ensure Focus Mode autoFade & recovery state are cleanly restored if device lost mid-stroke
      recoveryService.notifyNativeStrokeEnd();
      if (useUiStore.getState().isDrawing) {
        uiStoreActions.setIsDrawing(false);
      }

      const cur = latestBrushSyncRef.current;
      const isBgLayer = isBackgroundLayerId(cur.activeLayerId);
      const isBgEraser =
        (cur.tool === 'eraser' || Boolean(cur.brushSettings.isTransparentInk)) && isBgLayer;
      lastBrushSyncSigRef.current = computeNativeBrushSyncSignature(
        cur.tool,
        cur.brushSettings,
        cur.primaryColor,
        cur.secondaryColor,
        isBgLayer
      );
      void syncNativeFullBrushConfig(
        cur.tool,
        cur.brushSettings,
        cur.primaryColor,
        cur.secondaryColor,
        isBgEraser
      );

      const tipShape = latestCursorTipShapeRef.current;
      if (tipShape) {
        lastCursorShapeKeyRef.current = tipShape.key;
        void setNativeCursorShape({
          width: tipShape.width,
          height: tipShape.height,
          sdf: tipShape.sdf,
          contentScale: tipShape.contentScale,
        });
      }

      // Re-sync Wave 3 Symmetry Ruler, Stabilizer Mode, and GPU Cursor Pro options onto recovered GPU device
      const wave3 = readLatestWave3Prefs();
      const dims = docDimsRef.current;
      void setNativeSymmetryRuler(toDocSpaceSymmetryRuler(wave3.symmetry, dims.width, dims.height));
      void setNativeStabilizerMode(wave3.stabilizer.mode, wave3.stabilizer.pullStringRadiusPx);
      void setNativeCursorProOptions(wave3.cursorPro);
    };

    const unsubRecovered = subscribeNativeDeviceRecovered(handleDeviceRecovered);
    if (typeof window !== 'undefined') {
      window.addEventListener('ink:native-device-recovered', handleDeviceRecovered);
    }
    return () => {
      unsubRecovered();
      if (typeof window !== 'undefined') {
        window.removeEventListener('ink:native-device-recovered', handleDeviceRecovered);
      }
    };
  }, [nativeActive, hasOpenDocument, readLatestWave3Prefs]);

  const cursorRotationSpec = resolveBrushCursorRotationSpec(brushSettings, tool);

  // Sync GPU brush cursor config
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) return;
    const hideCursor =
      isModalOpen ||
      isEditingMovement ||
      isSpaceDown ||
      isPanning ||
      isRotating ||
      isZoomDragging ||
      isRotateModifier ||
      isResizingBrush ||
      !isNativeStrokeTool(tool) ||
      activeLayer?.type === 'vector';

    void setNativeCursor({
      size: Math.max(0.5, brushSettings.size || 12),
      thicknessRatio: Math.max(
        0.05,
        Math.min(20.0, Number.isFinite(thicknessRatio) && thicknessRatio > 0 ? thicknessRatio : 1.0)
      ),
      thicknessVertical,
      tipAngleDeg,
      isSquare,
      visible: !hideCursor,
      useTipShape: Boolean(cursorTipShape),
      tipAspect: cursorTipShape?.aspect ?? 1,
      rotationSource: cursorRotationSpec.enabled ? cursorRotationSpec.source : 'none',
      orientationOffsetDeg: cursorRotationSpec.orientationOffsetDeg,
    });
  }, [
    nativeActive,
    hasOpenDocument,
    tool,
    brushSettings.size,
    thicknessRatio,
    thicknessVertical,
    tipAngleDeg,
    isSquare,
    cursorTipShape,
    cursorRotationSpec.enabled,
    cursorRotationSpec.source,
    cursorRotationSpec.orientationOffsetDeg,
    isModalOpen,
    isEditingMovement,
    isSpaceDown,
    isPanning,
    isRotating,
    isZoomDragging,
    isRotateModifier,
    isResizingBrush,
  ]);

  // Sync interaction policy (tool classification, wheel mode, focus & modal guards)
  useEffect(() => {
    if (!nativeActive || !isWorkspaceVisible) return;
    const wheelMode: NativeWheelNavMode =
      wheelModeRaw === 'scroll'
        ? 'scroll'
        : wheelModeRaw === 'brush-size'
          ? 'brush-size'
          : 'zoom';

    const effectiveModifierKeys = isResizeCanvasModalOpen
      ? modifierKeys
      : getEffectiveModifierKeysForTool(modifierKeys, tool);

    void setNativePolicy({
      activeTool: classifyNativeTool(tool),
      nativeStrokeEnabled: nativeStrokeOwned && !isResizingBrush && !isEditingMovement,
      wheelMode,
      textInputFocused,
      workspaceInteracting,
      // A dock popover is not a modal: it only blocks the canvas under itself (occluder rects).
      modalOpen: isModalOpen,
      modifierKeys: extractNativeModifierKeyBindings(effectiveModifierKeys),
    });
  }, [
    nativeActive,
    isWorkspaceVisible,
    tool,
    nativeStrokeOwned,
    isResizingBrush,
    isEditingMovement,
    wheelModeRaw,
    modifierKeys,
    isResizeCanvasModalOpen,
    textInputFocused,
    workspaceInteracting,
    isModalOpen,
  ]);

  // Bidirectional camera sync between Rust 120–240Hz navigator and React useCanvasNavigation
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) return;

    // Push initial camera snapshot into Rust
    const initial = navigation
      ? navigation.getCameraState()
      : { pan, zoom, rotation, flipX, flipY };
    void setNativeCamera({
      panX: initial.pan.x,
      panY: initial.pan.y,
      zoom: initial.zoom,
      rotation: initial.rotation,
      flipX: initial.flipX,
      flipY: initial.flipY,
    });

    const unsubReactCam = navigation
      ? navigation.subscribeCamera((cam, meta) => {
          // Never echo native Rust camera events back over IPC (their rAF broadcast fires
          // asynchronously after `applyingNativeCameraRef` resets, which would otherwise
          // overwrite Rust's live gesture camera with 16-32ms stale coordinates -> ghosting/lag).
          if (applyingNativeCameraRef.current || meta?.source === 'native') return;
          void setNativeCamera({
            panX: cam.pan.x,
            panY: cam.pan.y,
            zoom: cam.zoom,
            rotation: cam.rotation,
            flipX: cam.flipX,
            flipY: cam.flipY,
          });
        })
      : () => {};

    const unsubNativeCam = subscribeNativeCamera((ev) => {
      if (!navigation?.setCameraLive) return;
      applyingNativeCameraRef.current = true;
      try {
        navigation.setCameraLive(
          {
            pan: { x: ev.panX, y: ev.panY },
            zoom: ev.zoom,
            rotation: ev.rotation,
            flipX: ev.flipX,
            flipY: ev.flipY,
          },
          ev.commit,
          'native'
        );
      } finally {
        applyingNativeCameraRef.current = false;
      }
    });

    return () => {
      unsubReactCam();
      unsubNativeCam();
    };
  }, [nativeActive, hasOpenDocument, navigation]);

  // Subscribe to throttled pointer stats (~30Hz) & stroke commits from Rust and forward active-pressure
  // transitions into BOTH `recoveryService` and `uiStoreActions.setIsDrawing` so native DX12 strokes
  // pause checkpoints/timelapse AND smoothly fade Focus Mode HUDs (`autoFadeWhileDrawing`).
  // (4 Hz GPU diagnostics are consumed solely by the isolated `NativeGpuPerfHud` leaf store.)
  useEffect(() => {
    if (!nativeActive || !hasOpenDocument) return;
    let wasPressureDown = false;

    const endNativeDrawingState = () => {
      if (wasPressureDown || recoveryService.getIsDrawingActive()) {
        wasPressureDown = false;
        recoveryService.notifyNativeStrokeEnd();
      }
      if (useUiStore.getState().isDrawing) {
        uiStoreActions.setIsDrawing(false);
      }
    };

    const unsubStat = subscribeNativePointerStat((stat) => {
      const pressureDown = typeof stat.pressure === 'number' && stat.pressure > 0.001;
      if (pressureDown) {
        if (!wasPressureDown) {
          wasPressureDown = true;
          if (!useUiStore.getState().isDrawing) {
            uiStoreActions.setIsDrawing(true);
          }
          // TASK-212 Part 2 (Step 1): fire stroke-start only on the up→down
          // transition. Previously this ran on every pointer-stat tick (~30-60 Hz),
          // churning recoveryService for the whole duration of a stroke.
          recoveryService.notifyNativeStrokeStart();
        }
      } else if (wasPressureDown) {
        endNativeDrawingState();
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('canvas-pointer-stat', {
            detail: {
              x: stat.docX,
              y: stat.docY,
              pressure: stat.pressure,
            },
          })
        );
      }
    });

    const unsubStrokeCommitted = subscribeNativeStrokeCommitted(() => {
      endNativeDrawingState();
    });

    const handleWindowBlur = () => {
      endNativeDrawingState();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', handleWindowBlur);
    }

    return () => {
      endNativeDrawingState();
      unsubStat();
      unsubStrokeCommitted();
      if (typeof window !== 'undefined') {
        window.removeEventListener('blur', handleWindowBlur);
      }
    };
  }, [nativeActive, hasOpenDocument]);

  const handleClearNativeCanvas = useCallback(() => {
    void clearNativeCanvas();
  }, []);

  return {
    nativeActive: nativeActive && isWorkspaceVisible,
    nativeStrokeOwned,
    onClearNativeCanvas: handleClearNativeCanvas,
  };
}
