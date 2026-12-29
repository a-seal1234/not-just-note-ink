import React, { useEffect, useRef } from 'react';
import {
  BrushSettings,
  CanvasDimensions,
  FillSettings,
  LayerItem,
  LiquifySettings,
  RetouchSettings,
  ToolType,
  hasPdfLinkedLayers,
  usesFillBrush,
} from '../../types/editor';
import {
  ModifierAction,
  resolveEffectiveSingleSwipeAction,
  resolveEffectiveTouchPanOnly,
} from '../../types/settings';
import {
  CanvasNavigationHandle,
  TOUCH_PALM_MAX_CONTACT_PX,
  isCanvasMultiTouchActive,
} from '../../hooks/useCanvasNavigation';
import {
  EYEDROPPER_OPTIONS_STORAGE_KEY,
  getEyedropperOptions,
  sanitizeEyedropperOptions,
  type EyedropperSampleOptions,
  type SampleColorCallOptions,
} from '../../hooks/drawing/useShapeAndFillTools';
import { screenToCanvas } from '../../utils/canvasUtils';
import { getEffectivePhysicalDpr } from '../../utils/interfaceScale';
import {
  getEffectiveModifierKeysForTool,
  resolvePointerModifierAction,
} from '../../utils/shortcutManager';
import {
  EYEDROPPER_OPTIONS_CHANGE_EVENT,
  NativeWebviewPenSample,
  NativeWebviewTouchSample,
  canNativeEngineHandleBrush,
  classifyNativeTool,
  dispatchEyedropperLoupe,
  flushNativeActiveStroke,
  isNativeStrokeTool,
  pushNativePenSamples,
  pushNativeTouchSamples,
  setNativePolicy,
  syncNativeFullBrushConfig,
} from '../../utils/nativeEngineBridge';
import { isBackgroundLayerId } from '../../hooks/drawing/types';
import { multiplayerService } from '../../services/multiplayerService';
import { isWorkspaceInteractionActive } from '../../utils/workspacePointerGuard';
import { artworkTimeTracker } from '../../utils/artworkTimeTracker';
import { recoveryService } from '../../services/recoveryService';
import {
  toolStoreActions,
  uiStoreActions,
  useDocumentStore,
  useToolStore,
  useUiStore,
} from '../../stores';
import { isWebEngineMode } from '../../utils/engineTransport';
import { extractCoalescedEvents, extractPredictedEvents } from './types';
import {
  CROSS_PAGE_STROKE_BUFFER_CAPACITY,
  StrokePointBuffer,
  closestPointOnRect,
  computeSlotEntryBoundaryPoint,
  findGapTargetSlot,
  getNotebookStrokeHandoffContext,
  hitTestSlotAtWorldPoint,
  isWorldPointInsideRect,
  runCrossPageStrokeHandoff,
  segmentRectExitPoint,
  screenPointFromWorldPoint,
  worldPointFromScreenPoint,
  type HandoffWorldFrame,
  type PenStateSnapshot,
  type ReplayPenPoint,
} from '../../utils/notebookHandoff';
import type { LayoutSlot } from '../../utils/notebookContracts';
import type { WorldPoint, WorldRect } from '../../utils/notebookLayout';
import {
  TOUCH_NAV_PEN_LIFT_DEBOUNCE_MS,
  type PenActivitySource,
  getPenActivity,
  notePenActivity,
  clearPenContact,
  resetPenActivity,
  subscribePenContactStart,
} from '../../utils/penActivity';

export { TOUCH_NAV_PEN_LIFT_DEBOUNCE_MS };

export type PalmRejectionMode = 'smart' | 'pen-only' | 'off';

export const PEN_PROXIMITY_PALM_GUARD_MS = 2500;
export const PALM_CONTACT_THRESHOLD_PX = 42;
export const TOUCH_LONG_PRESS_EYEDROPPER_MS = 450;
export const TOUCH_LONG_PRESS_MAX_MOVE_PX = 10;
export const TOUCH_MULTITOUCH_DISAMBIG_MS = 40;
export const TOUCH_MULTITOUCH_DISAMBIG_MOVE_PX = 6;
export const ACTIVE_STROKE_HW_PROBE_BACKOFF_MS = 180;
export const IDLE_HOVER_HW_PROBE_BACKOFF_MS = 1000;

/**
 * Continuous Scroll Phase 3 — runtime state of ONE in-flight cross-page
 * stroke handoff. Lives in a ref (never React state — the pen hot path must
 * stay allocation-light). Created when an active stroke crosses out of the
 * active page; consumed by `routePenSamplesAcrossPages` (buffering window)
 * and the handoff sequencing completion handler.
 */
interface CrossPageStrokeRuntime {
  /** The pen pointer id this handoff belongs to. */
  pointerId: number;
  /** Fixed-capacity buffer receiving pointer points during the handoff window. */
  buffer: StrokePointBuffer;
  /** Pen state at the origin stroke's exit boundary (entry interpolation seed). */
  exitPenState: PenStateSnapshot;
  /** Client CSS px of the destination entry boundary (camera-invariant). */
  entryClient: WorldPoint;
  /** Destination slot rect (World Space) — replay containment filter. */
  destSlotRect: WorldRect;
  /** Eraser contact at the crossing (replay samples keep the eraser flag). */
  isEraser: boolean;
  /** The pen lifted during the handoff window (replay ends with phase 3). */
  penUpPending: boolean;
  /** The stroke was cancelled during the handoff window (replay dropped). */
  cancelled: boolean;
}

const PALM_REJECTION_STORAGE_KEY = 'ink_studio_palm_rejection_mode_v1';
let cachedPalmRejectionMode: PalmRejectionMode | null = null;

export function getPalmRejectionMode(): PalmRejectionMode {
  const fromStore = useUiStore.getState().appSettings?.touchGestures?.palmRejection;
  if (fromStore === 'smart' || fromStore === 'pen-only' || fromStore === 'off') {
    cachedPalmRejectionMode = fromStore;
    return fromStore;
  }
  if (cachedPalmRejectionMode) return cachedPalmRejectionMode;
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(PALM_REJECTION_STORAGE_KEY);
      if (raw === 'smart' || raw === 'pen-only' || raw === 'off') {
        cachedPalmRejectionMode = raw;
        return raw;
      }
    }
  } catch {
    // Ignore storage errors
  }
  cachedPalmRejectionMode = 'smart';
  return 'smart';
}

export function setPalmRejectionMode(mode: PalmRejectionMode): void {
  cachedPalmRejectionMode = mode;
  try {
    uiStoreActions.updateTouchGestures({ palmRejection: mode });
  } catch {
    // Ignore store sync errors in isolated unit tests
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PALM_REJECTION_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Determines whether a `pointerType === 'touch'` pointerdown should be rejected to prevent
 * accidental palm strokes on both native and non-native tools.
 */
export function shouldRejectTouchDrawingStroke(params: {
  pointerType: string;
  tool: ToolType;
  mode?: PalmRejectionMode;
  penProximityGuardMs?: number;
  nowMs: number;
  lastPenActivityMs: number;
  isPenInContact?: boolean;
  contactWidth?: number;
  contactHeight?: number;
  isMultiTouchActive?: boolean;
  stylusOnlyDrawing?: boolean;
}): boolean {
  if (params.pointerType !== 'touch') return false;
  if (params.isMultiTouchActive) return true;
  // TASK-198 (Android): Settings "Stylus-only drawing" is the hard gate —
  // single-finger drawing is rejected outright regardless of palm mode.
  // Two-finger gestures never reach this drawing path (multi-touch handled
  // as navigation above), and finger UI taps target non-canvas elements.
  if (params.stylusOnlyDrawing) return true;
  const mode = params.mode ?? getPalmRejectionMode();
  if (mode === 'off') return false;
  if (mode === 'pen-only') return true;
  if (params.isPenInContact) return true;
  const guardMs =
    typeof params.penProximityGuardMs === 'number' && Number.isFinite(params.penProximityGuardMs)
      ? Math.max(0, params.penProximityGuardMs)
      : PEN_PROXIMITY_PALM_GUARD_MS;
  // Smart palm rejection: reject touch strokes when pen was recently active in proximity
  // OR when touch contact geometry indicates a palm/heel of hand rather than a fingertip.
  if (
    Number.isFinite(params.lastPenActivityMs) &&
    params.lastPenActivityMs >= 0 &&
    params.nowMs >= params.lastPenActivityMs &&
    params.nowMs - params.lastPenActivityMs <= guardMs
  ) {
    return true;
  }
  if (
    (typeof params.contactWidth === 'number' && params.contactWidth > PALM_CONTACT_THRESHOLD_PX) ||
    (typeof params.contactHeight === 'number' && params.contactHeight > PALM_CONTACT_THRESHOLD_PX)
  ) {
    return true;
  }
  return false;
}

/**
 * Determines whether a single-finger touch navigation gesture (1-finger pan/rotate/zoom/eyedropper)
 * should be rejected as an accidental palm.
 *
 * Unlike `shouldRejectTouchDrawingStroke`, this intentionally does NOT apply the long
 * `penProximityGuardMs` (2.5 s) or hover-only pen activity window — otherwise lifting a stylus and
 * immediately panning with one finger (including in "Pen-Only + 1-Finger Pan" mode) is silently
 * ignored. Instead, it only blocks while the pen is actively in contact, within a brief pen-lift
 * bounce window, or when the touch contact area exceeds `TOUCH_PALM_MAX_CONTACT_PX`.
 */
export function shouldRejectTouchNavigation(params: {
  pointerType: string;
  mode?: PalmRejectionMode;
  nowMs: number;
  isPenInContact?: boolean;
  lastPenContactEndMs?: number;
  contactWidth?: number;
  contactHeight?: number;
  isMultiTouchActive?: boolean;
}): boolean {
  if (params.pointerType !== 'touch') return false;
  if (params.isMultiTouchActive) return true;
  const mode = params.mode ?? getPalmRejectionMode();
  if (mode === 'off') return false;
  if (params.isPenInContact) return true;
  if (
    typeof params.lastPenContactEndMs === 'number' &&
    Number.isFinite(params.lastPenContactEndMs) &&
    params.lastPenContactEndMs >= 0 &&
    params.nowMs >= params.lastPenContactEndMs &&
    params.nowMs - params.lastPenContactEndMs <= TOUCH_NAV_PEN_LIFT_DEBOUNCE_MS
  ) {
    return true;
  }
  if (
    (typeof params.contactWidth === 'number' && params.contactWidth > TOUCH_PALM_MAX_CONTACT_PX) ||
    (typeof params.contactHeight === 'number' && params.contactHeight > TOUCH_PALM_MAX_CONTACT_PX)
  ) {
    return true;
  }
  return false;
}

export interface UseCanvasPointerHandlersParams {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  dimensions: CanvasDimensions;
  brushSettings: BrushSettings;
  fillSettings?: FillSettings;
  liquifySettings?: LiquifySettings;
  retouchSettings?: RetouchSettings;
  tool: ToolType;
  navigation?: CanvasNavigationHandle;
  /**
   * Continuous Scroll — pen/mouse pointerdown interception for seamless
   * neighbor-page activation. Return true to consume the event (a handoff
   * started; the caller preventDefault/stopPropagation and skips drawing).
   */
  onNeighborPointerDown?: (clientX: number, clientY: number) => boolean;
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  isSpaceDown: boolean;
  quickPalettePos: { x: number; y: number } | null;
  setQuickPalettePos: React.Dispatch<React.SetStateAction<{ x: number; y: number } | null>>;
  setIsResizingBrush: React.Dispatch<React.SetStateAction<boolean>>;
  resizeOriginRef: React.MutableRefObject<{ clientX: number; clientY: number }>;
  resizeStartSettingsRef: React.MutableRefObject<{ size: number; hardness: number }>;
  onStartPan: (e: React.PointerEvent) => void;
  onStartRotate: (e: React.PointerEvent) => void;
  onStartZoomDrag?: (e: React.PointerEvent) => void;
  onSampleColor?: (
    pt: { x: number; y: number },
    commit?: boolean,
    opts?: SampleColorCallOptions
  ) => void;
  onUndo?: () => void;
  onSwapColors?: () => void;
  onPointerDown: (e: React.PointerEvent<HTMLElement>, coalesced?: PointerEvent[]) => void;
  onPointerMove: (e: React.PointerEvent<HTMLElement>, coalesced?: PointerEvent[], predicted?: PointerEvent[]) => void;
  onPointerUp: (e: React.PointerEvent<HTMLElement>) => void;
  nativeCanvasActive?: boolean;
  nativeStrokeOwned?: boolean;
  /** A brush or eraser stroke starts that the native engine draws by itself. */
  onNativeStrokeStart?: () => void;
  activeLayer?: LayerItem;
  isMaskMode?: boolean;
}

export function useCanvasPointerHandlers({
  viewportRef,
  dimensions,
  brushSettings,
  fillSettings,
  liquifySettings,
  retouchSettings,
  tool,
  navigation,
  onNeighborPointerDown,
  pan,
  zoom,
  rotation,
  flipX,
  flipY,
  isSpaceDown,
  quickPalettePos,
  setQuickPalettePos,
  setIsResizingBrush,
  resizeOriginRef,
  resizeStartSettingsRef,
  onStartPan,
  onStartRotate,
  onStartZoomDrag,
  onSampleColor,
  onUndo,
  onSwapColors,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  nativeCanvasActive = false,
  nativeStrokeOwned,
  onNativeStrokeStart,
  activeLayer,
  isMaskMode = false,
}: UseCanvasPointerHandlersParams) {
  const tempEraserPrevToolRef = useRef<ToolType | null>(null);
  const touchSwappedPrevToolRef = useRef<ToolType | null>(null);
  const deferredRestoreTouchToolRef = useRef<boolean>(false);
  const activeDomPointerIdRef = useRef<number | null>(null);
  const activeNativePenPointerIdRef = useRef<number | null>(null);
  const activeNativePenTargetRef = useRef<HTMLElement | null>(null);
  const activeNativePenIsNavRef = useRef<boolean>(false);
  const activeNativePenAcceptedRef = useRef<boolean>(false);
  const nativePenFallbackEndCleanupRef = useRef<(() => void) | null>(null);
  const activeNativeTouchPointerIdRef = useRef<number | null>(null);
  const activeNativeTouchTargetRef = useRef<HTMLElement | null>(null);
  const activeNativeTouchStartRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const activeNativeTouchSentToRustRef = useRef<boolean>(false);
  const activeNativeTouchDisambigTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeNativeTouchPendingSamplesRef = useRef<NativeWebviewTouchSample[]>([]);
  const touchBridgeInFlightRef = useRef<boolean>(false);
  const touchBridgeQueueRef = useRef<NativeWebviewTouchSample[]>([]);
  const nativeTouchFallbackEndCleanupRef = useRef<(() => void) | null>(null);
  const ignoredPenPointerIdsRef = useRef<Set<number>>(new Set());
  const nativeHwTabletUntilMsRef = useRef<number>(0);
  const penBridgeInFlightRef = useRef<boolean>(false);
  const penBridgeQueueRef = useRef<NativeWebviewPenSample[]>([]);
  const penBridgeDisposedRef = useRef<boolean>(false);
  const pendingNativePenHoverSampleRef = useRef<NativeWebviewPenSample | null>(null);
  const pendingNativePenHoverRafRef = useRef<number | null>(null);
  const yieldTouchToPenRef = useRef<(source: PenActivitySource) => void>(() => {});
  const activeTouchIdsRef = useRef<Set<number>>(new Set());
  const touchLongPressCleanupRef = useRef<(() => void) | null>(null);
  // Continuous Scroll Phase 3 — cross-page continuous stroke handoff state
  // (refs only — the pen hot path never touches React state).
  const crossPageStrokeRef = useRef<CrossPageStrokeRuntime | null>(null);
  const lastPenInPageWorldRef = useRef<WorldPoint | null>(null);

  const cancelPendingNativePenHover = () => {
    pendingNativePenHoverSampleRef.current = null;
    if (
      pendingNativePenHoverRafRef.current !== null &&
      typeof cancelAnimationFrame === 'function'
    ) {
      cancelAnimationFrame(pendingNativePenHoverRafRef.current);
      pendingNativePenHoverRafRef.current = null;
    }
  };

  const nowPerfMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  const isPenEventInContact = (ev: { buttons?: number; pressure?: number }) => {
    const buttons = typeof ev.buttons === 'number' ? ev.buttons : 0;
    const hasLivePressure =
      typeof ev.pressure === 'number' && Number.isFinite(ev.pressure) && ev.pressure > 0.01;
    return (buttons & 1) !== 0 || (buttons & 32) !== 0 || hasLivePressure;
  };

  const clearNativePenFallbackEndListener = () => {
    nativePenFallbackEndCleanupRef.current?.();
    nativePenFallbackEndCleanupRef.current = null;
  };

  const clearNativeTouchFallbackEndListener = () => {
    nativeTouchFallbackEndCleanupRef.current?.();
    nativeTouchFallbackEndCleanupRef.current = null;
  };

  const restoreTouchSwappedTool = (forceImmediate: boolean = false) => {
    if (touchSwappedPrevToolRef.current === null) {
      deferredRestoreTouchToolRef.current = false;
      return;
    }
    if (
      !forceImmediate &&
      (touchBridgeInFlightRef.current || touchBridgeQueueRef.current.length > 0)
    ) {
      deferredRestoreTouchToolRef.current = true;
      return;
    }
    deferredRestoreTouchToolRef.current = false;
    const prev = touchSwappedPrevToolRef.current;
    touchSwappedPrevToolRef.current = null;
    toolStoreActions.selectTool(prev);
  };

  const buildNativeWebviewTouchSample = (
    ev: {
      clientX: number;
      clientY: number;
      pressure?: number;
      timeStamp?: number;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
    },
    phase: 1 | 2 | 3 | 4,
    isEraser: boolean = false
  ): NativeWebviewTouchSample => {
    const dpr = getEffectivePhysicalDpr();
    const sample: NativeWebviewTouchSample = {
      physX: ev.clientX * dpr,
      physY: ev.clientY * dpr,
      pressure: typeof ev.pressure === 'number' && Number.isFinite(ev.pressure) ? ev.pressure : 1.0,
      timestampMs:
        typeof ev.timeStamp === 'number' && Number.isFinite(ev.timeStamp) && ev.timeStamp > 0
          ? ev.timeStamp
          : nowPerfMs(),
      phase,
      isEraser,
    };
    if (ev.ctrlKey) sample.ctrlKey = true;
    if (ev.shiftKey) sample.shiftKey = true;
    if (ev.altKey) sample.altKey = true;
    return sample;
  };

  const dispatchTouchBridgeBatch = (batch: NativeWebviewTouchSample[]) => {
    if (batch.length === 0) return;
    touchBridgeInFlightRef.current = true;
    activeNativeTouchSentToRustRef.current = true;
    void pushNativeTouchSamples(batch)
      .then(() => {
        touchBridgeInFlightRef.current = false;
        if (!penBridgeDisposedRef.current && touchBridgeQueueRef.current.length > 0) {
          const next = touchBridgeQueueRef.current;
          touchBridgeQueueRef.current = [];
          dispatchTouchBridgeBatch(next);
          return;
        }
        if (deferredRestoreTouchToolRef.current) {
          restoreTouchSwappedTool(true);
        }
      })
      .catch((err) => {
        // Surface engine-side failures (wasm panic / rejected bridge push) —
        // see the pen-bridge catch for why this must not stay silent.
        console.error('[touch-bridge] native touch sample push failed:', err);
        touchBridgeInFlightRef.current = false;
        touchBridgeQueueRef.current = [];
        if (deferredRestoreTouchToolRef.current) {
          restoreTouchSwappedTool(true);
        }
      });
  };

  const forwardNativeWebviewTouchSamples = (samples: NativeWebviewTouchSample[]) => {
    if (samples.length === 0) return;
    // Mark stroke as submitted/queued immediately so a quick pointerup arriving while an initial
    // tool-swap IPC or prior batch is in flight still queues `phase 3` instead of stranding Rust.
    activeNativeTouchSentToRustRef.current = true;
    if (touchBridgeInFlightRef.current) {
      for (let i = 0; i < samples.length; i++) {
        touchBridgeQueueRef.current.push(samples[i]);
      }
      return;
    }
    dispatchTouchBridgeBatch(samples);
  };

  const flushBufferedNativeTouchSamples = () => {
    if (activeNativeTouchDisambigTimerRef.current !== null) {
      clearTimeout(activeNativeTouchDisambigTimerRef.current);
      activeNativeTouchDisambigTimerRef.current = null;
    }
    if (activeNativeTouchPendingSamplesRef.current.length === 0) return;
    if (activeTouchIdsRef.current.size >= 2 || isCanvasMultiTouchActive()) {
      activeNativeTouchPendingSamplesRef.current = [];
      return;
    }
    const batch = activeNativeTouchPendingSamplesRef.current;
    activeNativeTouchPendingSamplesRef.current = [];
    forwardNativeWebviewTouchSamples(batch);
  };

  const cancelActiveNativeTouchStroke = (
    e?: { currentTarget?: EventTarget | null },
    discardEngineStroke: boolean = true
  ) => {
    if (activeNativeTouchDisambigTimerRef.current !== null) {
      clearTimeout(activeNativeTouchDisambigTimerRef.current);
      activeNativeTouchDisambigTimerRef.current = null;
    }
    clearNativeTouchFallbackEndListener();
    const pointerId = activeNativeTouchPointerIdRef.current;
    const target = (e?.currentTarget as HTMLElement | null) ?? activeNativeTouchTargetRef.current;
    const hadSentToRust = activeNativeTouchSentToRustRef.current;
    activeNativeTouchPointerIdRef.current = null;
    activeNativeTouchTargetRef.current = null;
    activeNativeTouchStartRef.current = null;
    activeNativeTouchPendingSamplesRef.current = [];
    touchBridgeQueueRef.current = [];
    activeNativeTouchSentToRustRef.current = false;
    if (pointerId !== null) {
      try {
        if (target?.hasPointerCapture?.(pointerId)) {
          target.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore synthetic capture release errors
      }
      if (hadSentToRust && discardEngineStroke) {
        void flushNativeActiveStroke(false);
      }
      recoveryService.notifyNativeStrokeEnd();
      if (useUiStore.getState().isDrawing) {
        uiStoreActions.setIsDrawing(false);
      }
      restoreTouchSwappedTool(true);
    }
  };

  const armNativeTouchFallbackEndListener = (pointerId: number) => {
    if (typeof window === 'undefined') return;
    clearNativeTouchFallbackEndListener();
    const finishFromWindow = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      clearNativeTouchFallbackEndListener();
      if (activeNativeTouchPointerIdRef.current !== pointerId) return;
      if (ev.type === 'pointercancel') {
        cancelActiveNativeTouchStroke();
        return;
      }
      flushBufferedNativeTouchSamples();
      activeNativeTouchPointerIdRef.current = null;
      activeNativeTouchTargetRef.current = null;
      activeNativeTouchStartRef.current = null;
      const wasSent = activeNativeTouchSentToRustRef.current;
      activeNativeTouchSentToRustRef.current = false;
      if (wasSent) {
        forwardNativeWebviewTouchSamples([buildNativeWebviewTouchSample(ev, 3)]);
      }
      recoveryService.notifyNativeStrokeEnd();
      if (useUiStore.getState().isDrawing) {
        uiStoreActions.setIsDrawing(false);
      }
      restoreTouchSwappedTool();
    };
    window.addEventListener('pointerup', finishFromWindow, true);
    window.addEventListener('pointercancel', finishFromWindow, true);
    nativeTouchFallbackEndCleanupRef.current = () => {
      window.removeEventListener('pointerup', finishFromWindow, true);
      window.removeEventListener('pointercancel', finishFromWindow, true);
    };
  };

  const beginNativeWebviewTouchBridge = (
    e: React.PointerEvent<HTMLElement>,
    liveTool: ToolType,
    toolSwapped: boolean,
    useDisambigBuffer: boolean
  ) => {
    clearNativeTouchFallbackEndListener();
    if (activeNativeTouchDisambigTimerRef.current !== null) {
      clearTimeout(activeNativeTouchDisambigTimerRef.current);
      activeNativeTouchDisambigTimerRef.current = null;
    }
    const target = (e.currentTarget as HTMLElement | null) ?? viewportRef.current;
    activeNativeTouchPointerIdRef.current = e.pointerId;
    activeNativeTouchTargetRef.current = target;
    activeNativeTouchStartRef.current = { clientX: e.clientX, clientY: e.clientY };
    activeNativeTouchSentToRustRef.current = false;
    activeNativeTouchPendingSamplesRef.current = [];

    let captured = false;
    try {
      if (target?.setPointerCapture) {
        target.setPointerCapture(e.pointerId);
        captured = true;
      }
    } catch {
      // Ignore synthetic pointer capture errors
    }
    if (!captured) {
      armNativeTouchFallbackEndListener(e.pointerId);
    }

    // If dual pen/finger tools switched the active tool right on touch-down, push updated
    // native policy + brush config first so dab #1 renders with the finger tool immediately.
    if (toolSwapped) {
      const liveToolState = useToolStore.getState();
      const uiState = useUiStore.getState();
      const isBgLayer = isBackgroundLayerId(activeLayer?.id ?? '');
      const isBgEraser =
        (liveTool === 'eraser' || Boolean(liveToolState.brushSettings.isTransparentInk)) &&
        isBgLayer;
      touchBridgeInFlightRef.current = true;
      void Promise.all([
        setNativePolicy({
          activeTool: classifyNativeTool(liveTool),
          nativeStrokeEnabled: true,
          wheelMode: uiState.appSettings.modifierKeys?.mouseWheel ?? 'zoom',
          modalOpen: false,
          textInputFocused: false,
          workspaceInteracting: false,
          modifierKeys: getEffectiveModifierKeysForTool(uiState.appSettings.modifierKeys, liveTool),
        }),
        syncNativeFullBrushConfig(
          liveTool,
          liveToolState.brushSettings,
          liveToolState.primaryColor,
          liveToolState.secondaryColor,
          isBgEraser
        ),
      ])
        .catch(() => {})
        .finally(() => {
          touchBridgeInFlightRef.current = false;
          if (!penBridgeDisposedRef.current && touchBridgeQueueRef.current.length > 0) {
            const next = touchBridgeQueueRef.current;
            touchBridgeQueueRef.current = [];
            dispatchTouchBridgeBatch(next);
            return;
          }
          if (deferredRestoreTouchToolRef.current) {
            restoreTouchSwappedTool(true);
          }
        });
    }

    const coalesced = extractCoalescedEvents(e);
    const isEraser = liveTool === 'eraser';
    const samples: NativeWebviewTouchSample[] =
      coalesced.length > 0
        ? coalesced.map((ev, idx) => buildNativeWebviewTouchSample(ev, idx === 0 ? 1 : 2, isEraser))
        : [buildNativeWebviewTouchSample(e, 1, isEraser)];

    if (useDisambigBuffer) {
      activeNativeTouchPendingSamplesRef.current.push(...samples);
      activeNativeTouchDisambigTimerRef.current = setTimeout(() => {
        activeNativeTouchDisambigTimerRef.current = null;
        if (activeNativeTouchPointerIdRef.current !== e.pointerId) return;
        flushBufferedNativeTouchSamples();
      }, TOUCH_MULTITOUCH_DISAMBIG_MS);
    } else {
      forwardNativeWebviewTouchSamples(samples);
    }
  };

  const endNativeWebviewTouchBridge = (
    e: React.PointerEvent<HTMLElement>,
    cancelled: boolean = false
  ): boolean => {
    const pointerId = activeNativeTouchPointerIdRef.current;
    if (pointerId === null || pointerId !== e.pointerId) return false;
    if (cancelled) {
      cancelActiveNativeTouchStroke(e);
      return true;
    }
    flushBufferedNativeTouchSamples();
    clearNativeTouchFallbackEndListener();
    activeNativeTouchPointerIdRef.current = null;
    const target = (e.currentTarget as HTMLElement | null) ?? activeNativeTouchTargetRef.current;
    activeNativeTouchTargetRef.current = null;
    activeNativeTouchStartRef.current = null;
    const wasSent = activeNativeTouchSentToRustRef.current;
    activeNativeTouchSentToRustRef.current = false;
    try {
      if (target?.hasPointerCapture?.(e.pointerId)) {
        target.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore synthetic capture release errors
    }
    if (wasSent) {
      forwardNativeWebviewTouchSamples([buildNativeWebviewTouchSample(e, 3)]);
    }
    return true;
  };

  const buildNativeWebviewPenSample = (
    ev: {
      clientX: number;
      clientY: number;
      pressure?: number;
      tiltX?: number;
      tiltY?: number;
      twist?: number;
      timeStamp?: number;
      button?: number;
      buttons?: number;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
    },
    phase: 0 | 1 | 2 | 3 | 4,
    mods?: {
      spaceKey?: boolean;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
    }
  ): NativeWebviewPenSample => {
    const dpr = getEffectivePhysicalDpr();
    const isEraser = ev.button === 5 || ((ev.buttons ?? 0) & 32) !== 0;
    const sample: NativeWebviewPenSample = {
      physX: ev.clientX * dpr,
      physY: ev.clientY * dpr,
      pressure: typeof ev.pressure === 'number' && Number.isFinite(ev.pressure) ? ev.pressure : 0.5,
      tiltX: typeof ev.tiltX === 'number' && Number.isFinite(ev.tiltX) ? ev.tiltX : 0,
      tiltY: typeof ev.tiltY === 'number' && Number.isFinite(ev.tiltY) ? ev.tiltY : 0,
      twist: typeof ev.twist === 'number' && Number.isFinite(ev.twist) ? ev.twist : 0,
      timestampMs:
        typeof ev.timeStamp === 'number' && Number.isFinite(ev.timeStamp) && ev.timeStamp > 0
          ? ev.timeStamp
          : nowPerfMs(),
      phase,
      isEraser,
    };
    if (mods?.spaceKey) sample.spaceKey = true;
    if (mods?.ctrlKey || ev.ctrlKey) sample.ctrlKey = true;
    if (mods?.shiftKey || ev.shiftKey) sample.shiftKey = true;
    if (mods?.altKey || ev.altKey) sample.altKey = true;
    return sample;
  };

  const dispatchPenBridgeBatch = (batch: NativeWebviewPenSample[]) => {
    if (batch.length === 0) return;
    penBridgeInFlightRef.current = true;
    void pushNativePenSamples(batch)
      .then((accepted) => {
        penBridgeInFlightRef.current = false;
        const ts = nowPerfMs();
        if (accepted) {
          const lastPhase = batch[batch.length - 1]?.phase;
          if (batch.some((s) => s.phase === 1 || s.phase === 2)) {
            activeNativePenAcceptedRef.current = lastPhase !== 3 && lastPhase !== 4;
          } else if (lastPhase === 3 || lastPhase === 4) {
            activeNativePenAcceptedRef.current = false;
          }
          nativeHwTabletUntilMsRef.current = 0;
          if (!penBridgeDisposedRef.current && penBridgeQueueRef.current.length > 0) {
            const nextBatch = penBridgeQueueRef.current;
            penBridgeQueueRef.current = [];
            dispatchPenBridgeBatch(nextBatch);
          }
        } else {
          if (!penBridgeDisposedRef.current) {
            // Never discard a queued new stroke probe (phase 1) behind a rejected prior
            // hover, lift (phase 3), or previous-stroke batch.
            const downIdx = penBridgeQueueRef.current.findIndex((s) => s.phase === 1);
            if (downIdx >= 0) {
              const strokeBatch = penBridgeQueueRef.current.slice(downIdx);
              penBridgeQueueRef.current = [];
              dispatchPenBridgeBatch(strokeBatch);
              return;
            }
            // If Rust already accepted an earlier batch for this active stroke and pen-up
            // (phase 3) is queued, still deliver phase 3 so Rust never stays wedged in contact.
            if (activeNativePenAcceptedRef.current) {
              const upIdx = penBridgeQueueRef.current.findIndex((s) => s.phase === 3);
              if (upIdx >= 0) {
                const upSample = penBridgeQueueRef.current[upIdx];
                penBridgeQueueRef.current = [];
                activeNativePenAcceptedRef.current = false;
                dispatchPenBridgeBatch([upSample]);
                return;
              }
            }
          }
          // During an active pen drag, probe again in 180 ms (instead of 1500 ms) so if
          // hardware WinTab / Win32 Ink stalls mid-stroke, WebView2 rescues immediately.
          const backoffMs =
            activeNativePenPointerIdRef.current !== null
              ? ACTIVE_STROKE_HW_PROBE_BACKOFF_MS
              : IDLE_HOVER_HW_PROBE_BACKOFF_MS;
          nativeHwTabletUntilMsRef.current = ts + backoffMs;
          penBridgeQueueRef.current = [];
        }
      })
      .catch((err) => {
        // Surface engine-side failures (wasm panic / rejected bridge push).
        // Silently dropping them used to leave the canvas frozen with zero
        // diagnostics — the dev error overlay renders these via console.error.
        console.error('[pen-bridge] native pen sample push failed:', err);
        penBridgeInFlightRef.current = false;
        penBridgeQueueRef.current = [];
      });
  };

  const forwardNativeWebviewPenSamples = (
    samples: NativeWebviewPenSample[],
    forceProbe: boolean
  ) => {
    if (samples.length === 0) return;
    const now = nowPerfMs();
    if (!forceProbe && now < nativeHwTabletUntilMsRef.current) {
      return;
    }
    if (penBridgeInFlightRef.current) {
      const queue = penBridgeQueueRef.current;
      // During Space/chord camera navigation, collapse consecutive queued drag moves to the
      // latest cursor position so high-rate WebView2 stylus moves never build an IPC backlog.
      if (
        activeNativePenIsNavRef.current &&
        samples.every((s) => s.phase === 2)
      ) {
        const latest = samples[samples.length - 1];
        if (queue.length > 0 && queue[queue.length - 1].phase === 2) {
          queue[queue.length - 1] = latest;
        } else {
          queue.push(latest);
        }
      } else {
        for (let i = 0; i < samples.length; i++) {
          queue.push(samples[i]);
        }
      }
      return;
    }
    dispatchPenBridgeBatch(samples);
  };

  const armNativePenFallbackEndListener = (pointerId: number) => {
    if (typeof window === 'undefined') return;
    clearNativePenFallbackEndListener();
    const finishFromWindow = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      clearNativePenFallbackEndListener();
      if (activeNativePenPointerIdRef.current !== pointerId) return;
      activeNativePenPointerIdRef.current = null;
      activeNativePenIsNavRef.current = false;
      const wasAccepted = activeNativePenAcceptedRef.current;
      activeNativePenAcceptedRef.current = false;
      activeNativePenTargetRef.current = null;
      forwardNativeWebviewPenSamples([buildNativeWebviewPenSample(ev, 3)], wasAccepted);
      recoveryService.notifyNativeStrokeEnd();
      if (useUiStore.getState().isDrawing) {
        uiStoreActions.setIsDrawing(false);
      }
      if (tempEraserPrevToolRef.current !== null) {
        const prev = tempEraserPrevToolRef.current;
        tempEraserPrevToolRef.current = null;
        toolStoreActions.selectTool(prev);
      }
    };
    window.addEventListener('pointerup', finishFromWindow, true);
    window.addEventListener('pointercancel', finishFromWindow, true);
    nativePenFallbackEndCleanupRef.current = () => {
      window.removeEventListener('pointerup', finishFromWindow, true);
      window.removeEventListener('pointercancel', finishFromWindow, true);
    };
  };

  const beginNativeWebviewPenBridge = (
    e: React.PointerEvent<HTMLElement>,
    isNavGesture: boolean = false
  ) => {
    cancelPendingNativePenHover();
    clearNativePenFallbackEndListener();
    // Clear any prior hover backoff immediately so incoming pointermove (phase 2) events queue
    // cleanly behind the phase 1 probe while its IPC is in flight; if hardware WinTab/Win32 Ink
    // genuinely owns the stroke, the phase 1 reply (accepted=false) will re-arm backoff & clear.
    nativeHwTabletUntilMsRef.current = 0;
    if (penBridgeQueueRef.current.length > 0) {
      penBridgeQueueRef.current = penBridgeQueueRef.current.filter((s) => s.phase !== 0);
    }
    const prevPenId = activeNativePenPointerIdRef.current;
    const prevPenTarget = activeNativePenTargetRef.current;
    if (prevPenId !== null && prevPenId !== e.pointerId) {
      try {
        if (prevPenTarget?.hasPointerCapture?.(prevPenId)) {
          prevPenTarget.releasePointerCapture(prevPenId);
        }
      } catch {
        // Ignore synthetic capture release errors
      }
    }
    const target = (e.currentTarget as HTMLElement | null) ?? viewportRef.current;
    activeNativePenPointerIdRef.current = e.pointerId;
    activeNativePenTargetRef.current = target;
    activeNativePenIsNavRef.current = isNavGesture;
    activeNativePenAcceptedRef.current = false;
    // Phase 3 — fresh stroke: no in-page world point yet (a stale point from
    // a previous stroke would corrupt the crossing's exit-boundary math).
    lastPenInPageWorldRef.current = null;
    let captured = false;
    try {
      if (target?.setPointerCapture) {
        target.setPointerCapture(e.pointerId);
        captured = true;
      }
    } catch {
      // Ignore synthetic pointer capture errors (e.g. during window reactivation or adopted move)
    }
    if (!captured) {
      armNativePenFallbackEndListener(e.pointerId);
    }
    const mods = {
      spaceKey: isSpaceDown,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
    };
    const samples: NativeWebviewPenSample[] = isNavGesture
      ? [buildNativeWebviewPenSample(e, 1, mods)]
      : (() => {
          const coalesced = extractCoalescedEvents(e);
          return coalesced.length > 0
            ? coalesced.map((ev, idx) => buildNativeWebviewPenSample(ev, idx === 0 ? 1 : 2, mods))
            : [buildNativeWebviewPenSample(e, 1, mods)];
        })();
    forwardNativeWebviewPenSamples(samples, true);
  };

  const endNativeWebviewPenBridge = (e: React.PointerEvent<HTMLElement>) => {
    const pointerId = activeNativePenPointerIdRef.current;
    if (pointerId === null || pointerId !== e.pointerId) return false;
    clearNativePenFallbackEndListener();
    activeNativePenPointerIdRef.current = null;
    activeNativePenIsNavRef.current = false;
    const wasAccepted = activeNativePenAcceptedRef.current;
    activeNativePenAcceptedRef.current = false;
    const target = (e.currentTarget as HTMLElement | null) ?? activeNativePenTargetRef.current;
    activeNativePenTargetRef.current = null;
    try {
      if (target?.hasPointerCapture?.(e.pointerId)) {
        target.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore synthetic capture release errors
    }
    forwardNativeWebviewPenSamples([buildNativeWebviewPenSample(e, 3)], wasAccepted);
    return true;
  };

  // ------------------------------------------------- Phase 3: cross-page
  // Continuous stroke continuation (slot-aware handoff). The in-page hot
  // path stays byte-identical: `routePenSamplesAcrossPages` returns the
  // ORIGINAL batch reference when every point stays inside the active page
  // (or no handoff context is registered — single-page mode short-circuits
  // on one null check).

  /**
   * The post-handoff world frame (camera + slot-anchored active rect +
   * viewport client origin) for replay re-projection. Buffered client
   * positions are camera-invariant across the 0-px handoff (freeze
   * identity), so re-projecting them through this frame yields the same
   * world points they had under the pre-handoff frame.
   */
  const getHandoffWorldFrame = (): HandoffWorldFrame | null => {
    const ctx = getNotebookStrokeHandoffContext();
    const camera = ctx?.getCamera() ?? null;
    const active = ctx?.getActiveRect() ?? null;
    const el = viewportRef.current;
    if (!camera || !active || !el) return null;
    const rect = el.getBoundingClientRect();
    return { camera, activeRect: active, viewportLeft: rect.left, viewportTop: rect.top };
  };

  /** Resolves when the pen bridge is idle (no in-flight push, empty queue). */
  const waitForPenBridgeIdle = (timeoutMs: number): Promise<void> =>
    new Promise((resolve) => {
      const startedAt = nowPerfMs();
      const check = () => {
        if (!penBridgeInFlightRef.current && penBridgeQueueRef.current.length === 0) {
          resolve();
          return;
        }
        if (nowPerfMs() - startedAt >= timeoutMs) {
          // Best-effort: proceed despite a busy bridge (bounded wait).
          resolve();
          return;
        }
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(check);
        } else {
          setTimeout(check, 8);
        }
      };
      check();
    });

  /** A replay sample from a buffered point (eraser flag from the crossing). */
  const buildReplayPenSample = (p: ReplayPenPoint, isEraser: boolean): NativeWebviewPenSample =>
    buildNativeWebviewPenSample(
      {
        clientX: p.clientX,
        clientY: p.clientY,
        pressure: p.pressure,
        tiltX: p.tiltX,
        tiltY: p.tiltY,
        twist: p.twist,
        timeStamp: p.timestampMs,
        button: isEraser ? 5 : 0,
        buttons: isEraser ? 32 : 1,
      },
      p.phase
    );

  /** Builds a pen sample at a client position with an explicit pen state. */
  const buildPenSampleAtClient = (
    clientX: number,
    clientY: number,
    phase: 1 | 2 | 3,
    pen: PenStateSnapshot,
    timestampMs: number,
    isEraser: boolean
  ): NativeWebviewPenSample =>
    buildNativeWebviewPenSample(
      {
        clientX,
        clientY,
        pressure: pen.pressure,
        tiltX: pen.tiltX,
        tiltY: pen.tiltY,
        twist: pen.twist,
        timeStamp: timestampMs,
        button: isEraser ? 5 : 0,
        buttons: isEraser ? 32 : 1,
      },
      phase
    );

  /**
   * Starts the cross-page stroke handoff sequence for a detected page
   * crossing: computes the origin exit boundary + destination entry boundary,
   * buffers the crossing sample and the batch tail immediately (no point is
   * lost while the async handoff runs), then runs the injected sequencing
   * (clip-commit → handoff → replay) from utils/notebookHandoff.
   */
  const startCrossPageStrokeHandoff = (
    pointerId: number,
    samples: NativeWebviewPenSample[],
    prefix: NativeWebviewPenSample[],
    crossing: {
      sample: NativeWebviewPenSample;
      world: WorldPoint;
      target: LayoutSlot;
      lastInside: WorldPoint | null;
    }
  ): void => {
    const ctx = getNotebookStrokeHandoffContext();
    if (!ctx) return;
    const layout = ctx.getLayout();
    const active = ctx.getActiveRect();
    const camera = ctx.getCamera();
    const el = viewportRef.current;
    if (!layout || !active || !camera || !el) return;
    const { sample, world, target, lastInside } = crossing;
    // BUG #17: `screenPointFromWorldPoint` returns VIEWPORT-LOCAL coords, but
    // `buildNativeWebviewPenSample` expects WINDOW client coords (and the
    // replay subtracts the viewport origin again). Add the viewport offset.
    const vpRect = el.getBoundingClientRect();
    // Origin exit boundary: the segment last-inside → crossing point, clipped
    // at the active page's rect edge (the clip-commit anchor).
    const from = lastInside ?? world;
    const exitRaw = segmentRectExitPoint(from, world, active) ?? world;
    const exitWorld = closestPointOnRect(active, exitRaw);
    const exitClient = screenPointFromWorldPoint(exitWorld, camera, active);
    exitClient.x += vpRect.left;
    exitClient.y += vpRect.top;
    // Destination entry boundary: the ray from the exit point along the
    // stroke direction ∩ the destination slot rect (fallback: nearest
    // boundary point). The replay starts HERE — never at the raw exit point.
    const dirWorld = { x: world.x - exitWorld.x, y: world.y - exitWorld.y };
    const entryWorld = computeSlotEntryBoundaryPoint(exitWorld, dirWorld, target.rect);
    const entryClient = screenPointFromWorldPoint(entryWorld, camera, active);
    entryClient.x += vpRect.left;
    entryClient.y += vpRect.top;
    // BUG #17: capture the PRE-handoff world frame (camera + active rect +
    // viewport origin) BEFORE `beginHandoff` re-centers the camera in `cross`
    // layouts, so the replay can re-project buffered points correctly.
    const preFrame: HandoffWorldFrame = { camera, activeRect: active, viewportLeft: vpRect.left, viewportTop: vpRect.top };

    const state: CrossPageStrokeRuntime = {
      pointerId,
      buffer: new StrokePointBuffer(CROSS_PAGE_STROKE_BUFFER_CAPACITY),
      exitPenState: {
        pressure: sample.pressure,
        tiltX: sample.tiltX,
        tiltY: sample.tiltY,
        twist: sample.twist,
      },
      entryClient,
      destSlotRect: target.rect,
      isEraser: Boolean(sample.isEraser),
      penUpPending: false,
      cancelled: false,
    };
    crossPageStrokeRef.current = state;
    // Buffer the crossing sample + batch tail IMMEDIATELY — every incoming
    // point during the async handoff is buffered (never dropped, never
    // forwarded raw: no stray marks inside the pageGap).
    const dpr = getEffectivePhysicalDpr();
    const crossingIdx = samples.indexOf(sample);
    for (let i = crossingIdx; i < samples.length; i++) {
      const s = samples[i];
      state.buffer.push(s.physX / dpr, s.physY / dpr, s.pressure, s.tiltX, s.tiltY, s.twist, s.timestampMs);
    }
    // The origin stroke is committed at the boundary — the bridge no longer
    // has a pending commit for this pointer.
    activeNativePenAcceptedRef.current = false;
    lastPenInPageWorldRef.current = null;

    // Clip-commit batch: in-page prefix + exit phase-2 + phase-3 (atomic —
    // pushed directly once the pen bridge is idle, awaited BEFORE the
    // handoff re-expresses the camera).
    const clipBatch: NativeWebviewPenSample[] = [
      ...prefix,
      buildPenSampleAtClient(exitClient.x, exitClient.y, 2, state.exitPenState, sample.timestampMs, state.isEraser),
      buildPenSampleAtClient(exitClient.x, exitClient.y, 3, state.exitPenState, sample.timestampMs, state.isEraser),
    ];

    void runCrossPageStrokeHandoff({
      buffer: state.buffer,
      exitPenState: state.exitPenState,
      exitTimestampMs: sample.timestampMs,
      exitWorld,
      entryClient,
      destRect: target.rect,
      getWorldFrame: getHandoffWorldFrame,
      getPreHandoffFrame: () => preFrame,
      pushClipCommit: async () => {
        await waitForPenBridgeIdle(500);
        if (state.cancelled) return false;
        return pushNativePenSamples(clipBatch);
      },
      beginHandoff: () => ctx.beginHandoffToSlot(target),
      awaitHandoffCompletion: () => ctx.awaitHandoffCompletion(),
      isPenUpPending: () => state.penUpPending,
      isCancelled: () => state.cancelled,
      emitReplay: (points) => {
        const batch: NativeWebviewPenSample[] = points.map((p) => buildReplayPenSample(p, state.isEraser));
        forwardNativeWebviewPenSamples(batch, true);
      },
    }).then((outcome) => {
      if (crossPageStrokeRef.current === state) {
        crossPageStrokeRef.current = null;
      }
      lastPenInPageWorldRef.current = null;
      if (outcome === 'replayed' && !state.penUpPending) {
        // The destination stroke is live on the engine — a later pointerup
        // commits it (normal bridge end path).
        activeNativePenAcceptedRef.current = true;
        return;
      }
      // Pen already up (replayed with phase 3) or aborted/cancelled: the
      // stroke sequence is over — run the native-stroke end cleanup.
      activeNativePenAcceptedRef.current = false;
      recoveryService.notifyNativeStrokeEnd();
      if (useUiStore.getState().isDrawing) {
        uiStoreActions.setIsDrawing(false);
      }
      if (tempEraserPrevToolRef.current !== null) {
        const prev = tempEraserPrevToolRef.current;
        tempEraserPrevToolRef.current = null;
        toolStoreActions.selectTool(prev);
      }
      restoreTouchSwappedTool();
    });
  };

  /**
   * Phase 3 — cross-page stroke routing (pen hot path). Returns the samples
   * to forward through the pen bridge NOW:
   *  - the FULL batch when every point stays inside the active page (the
   *    in-page path is byte-identical — same array reference, same forward
   *    call as Phase 2B),
   *  - the in-page prefix when a page crossing starts (the tail + crossing
   *    point are buffered by the handoff sequence),
   *  - [] while a handoff buffers incoming points.
   * Single-page mode (no registered context) returns the batch untouched —
   * zero overhead (one null check per pointermove batch).
   */
  const routePenSamplesAcrossPages = (
    samples: NativeWebviewPenSample[],
    pointerId: number
  ): NativeWebviewPenSample[] => {
    const xState = crossPageStrokeRef.current;
    if (xState) {
      if (xState.pointerId !== pointerId) return samples;
      // Buffering window: every incoming point is buffered (never forwarded,
      // never lost) until the handoff sequence replays or aborts it.
      const dpr = getEffectivePhysicalDpr();
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i];
        xState.buffer.push(
          s.physX / dpr,
          s.physY / dpr,
          s.pressure,
          s.tiltX,
          s.tiltY,
          s.twist,
          s.timestampMs
        );
      }
      return [];
    }
    const ctx = getNotebookStrokeHandoffContext();
    if (!ctx || activeNativePenIsNavRef.current) return samples;
    const layout = ctx.getLayout();
    const active = ctx.getActiveRect();
    const camera = ctx.getCamera();
    const el = viewportRef.current;
    if (!layout || !active || !camera || !el) return samples;
    const vpRect = el.getBoundingClientRect();
    const viewportLeft = vpRect.left;
    const viewportTop = vpRect.top;
    const dpr = getEffectivePhysicalDpr();
    const forward: NativeWebviewPenSample[] = [];
    let crossing: {
      sample: NativeWebviewPenSample;
      world: WorldPoint;
      target: LayoutSlot;
      lastInside: WorldPoint | null;
    } | null = null;
    let lastInside = lastPenInPageWorldRef.current;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      const world = worldPointFromScreenPoint(
        { x: s.physX / dpr - viewportLeft, y: s.physY / dpr - viewportTop },
        camera,
        active
      );
      if (isWorldPointInsideRect(world.x, world.y, active)) {
        lastInside = world;
        if (!crossing) forward.push(s);
        continue;
      }
      if (crossing) continue; // tail of an in-progress crossing — buffered later
      // Out of the active page — resolve the crossing target by SLOT:
      // 1. exact slot containment (ALL slots — cross arms repeat pageIds),
      // 2. the pageGap band between the active rect and an adjacent slot.
      let target = hitTestSlotAtWorldPoint(world.x, world.y, layout.slots);
      if (target && target.pageId === active.pageId) target = null;
      if (!target) {
        const gapTarget = findGapTargetSlot(world, active, layout.slots, layout.pageGap);
        if (gapTarget && gapTarget.pageId !== active.pageId) target = gapTarget;
      }
      if (!target) {
        // No neighbor across the boundary (gap void / same-page duplicate /
        // outside the layout): drop the point — stray marks outside the
        // active page are never drawn.
        continue;
      }
      crossing = { sample: s, world, target, lastInside };
    }
    lastPenInPageWorldRef.current = lastInside;
    if (!crossing) {
      // Fully in-page (or every out-of-page point dropped): forward the kept
      // samples. When nothing was dropped this IS the original batch.
      return forward.length === samples.length ? samples : forward;
    }
    startCrossPageStrokeHandoff(pointerId, samples, forward, crossing);
    return [];
  };

  const scheduleNativeWebviewPenHover = (e: React.PointerEvent<HTMLElement>) => {
    const now = nowPerfMs();
    if (now < nativeHwTabletUntilMsRef.current) {
      return;
    }
    const sample = buildNativeWebviewPenSample(e, 0);
    sample.pressure = 0;
    pendingNativePenHoverSampleRef.current = sample;
    if (pendingNativePenHoverRafRef.current !== null) {
      return;
    }
    const flush = () => {
      pendingNativePenHoverRafRef.current = null;
      const latest = pendingNativePenHoverSampleRef.current;
      pendingNativePenHoverSampleRef.current = null;
      if (!latest || activeNativePenPointerIdRef.current !== null) return;
      forwardNativeWebviewPenSamples([latest], false);
    };
    if (typeof requestAnimationFrame === 'function') {
      pendingNativePenHoverRafRef.current = requestAnimationFrame(flush);
    } else {
      flush();
    }
  };

  // Track stylus proximity/activity for smart palm rejection on non-native tools (#7.20)
  // and suppress Chromium/WebView2 OS pen-panning via a non-passive pointermove listener.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const recordPen = (ev: PointerEvent) => {
      if (ev.pointerType !== 'pen') return;
      if (ev.type === 'pointerdown') {
        notePenActivity('down');
      } else if (ev.type === 'pointerup' || ev.type === 'pointercancel') {
        notePenActivity('up');
      } else if (ev.type === 'pointermove') {
        notePenActivity(isPenEventInContact(ev) ? 'down' : 'hover');
      }
    };
    resetPenActivity();
    const unsubscribePenContact = subscribePenContactStart((source) =>
      yieldTouchToPenRef.current(source)
    );
    const trackNonCanvasPenDown = (ev: PointerEvent) => {
      if (ev.pointerType !== 'pen') return;
      const targetEl = ev.target instanceof Element ? ev.target : null;
      if (!targetEl?.closest?.('[data-testid="canvas-interaction-surface"]')) {
        ignoredPenPointerIdsRef.current.add(ev.pointerId);
      }
    };
    const trackPointerEnd = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch') {
        activeTouchIdsRef.current.delete(ev.pointerId);
      } else if (ev.pointerType === 'pen') {
        ignoredPenPointerIdsRef.current.delete(ev.pointerId);
      }
    };
    penBridgeDisposedRef.current = false;
    const resetProbeBackoffOnReturn = () => {
      nativeHwTabletUntilMsRef.current = 0;
    };
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        nativeHwTabletUntilMsRef.current = 0;
      }
    };
    const resetOnBlur = () => {
      cancelPendingNativePenHover();
      clearNativePenFallbackEndListener();
      penBridgeQueueRef.current = [];
      nativeHwTabletUntilMsRef.current = 0;
      activeNativePenAcceptedRef.current = false;
      ignoredPenPointerIdsRef.current.clear();
      clearPenContact();
      activeTouchIdsRef.current.clear();
      touchLongPressCleanupRef.current?.();
      touchLongPressCleanupRef.current = null;
      cancelActiveNativeTouchStroke();
      const penId = activeNativePenPointerIdRef.current;
      const penTarget = activeNativePenTargetRef.current;
      activeNativePenPointerIdRef.current = null;
      activeNativePenTargetRef.current = null;
      activeNativePenIsNavRef.current = false;
      if (penId !== null) {
        try {
          if (penTarget?.hasPointerCapture?.(penId)) {
            penTarget.releasePointerCapture(penId);
          }
        } catch {
          // Ignore synthetic capture release errors
        }
        recoveryService.notifyNativeStrokeEnd();
        if (useUiStore.getState().isDrawing) {
          uiStoreActions.setIsDrawing(false);
        }
      }
      if (tempEraserPrevToolRef.current !== null) {
        const prev = tempEraserPrevToolRef.current;
        tempEraserPrevToolRef.current = null;
        toolStoreActions.selectTool(prev);
      }
    };
    const preventPenPanScroll = (ev: PointerEvent) => {
      if (
        ev.pointerType === 'pen' &&
        (ev.buttons !== 0 || activeNativePenPointerIdRef.current === ev.pointerId)
      ) {
        ev.preventDefault();
      }
    };
    const vp = viewportRef.current;
    vp?.addEventListener('pointermove', preventPenPanScroll, { passive: false });
    window.addEventListener('pointermove', recordPen, { passive: true });
    window.addEventListener('pointerdown', recordPen, { passive: true, capture: true });
    window.addEventListener('pointerdown', trackNonCanvasPenDown, true);
    window.addEventListener('pointerup', recordPen, { passive: true, capture: true });
    window.addEventListener('pointercancel', recordPen, { passive: true, capture: true });
    window.addEventListener('pointerup', trackPointerEnd, true);
    window.addEventListener('pointercancel', trackPointerEnd, true);
    window.addEventListener('blur', resetOnBlur);
    window.addEventListener('focus', resetProbeBackoffOnReturn);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      unsubscribePenContact();
      resetPenActivity();
      penBridgeDisposedRef.current = true;
      penBridgeQueueRef.current = [];
      touchBridgeQueueRef.current = [];
      cancelPendingNativePenHover();
      clearNativePenFallbackEndListener();
      clearNativeTouchFallbackEndListener();
      if (activeNativeTouchDisambigTimerRef.current !== null) {
        clearTimeout(activeNativeTouchDisambigTimerRef.current);
        activeNativeTouchDisambigTimerRef.current = null;
      }
      ignoredPenPointerIdsRef.current.clear();
      vp?.removeEventListener('pointermove', preventPenPanScroll);
      window.removeEventListener('pointermove', recordPen);
      window.removeEventListener('pointerdown', recordPen, true);
      window.removeEventListener('pointerdown', trackNonCanvasPenDown, true);
      window.removeEventListener('pointerup', recordPen, true);
      window.removeEventListener('pointercancel', recordPen, true);
      window.removeEventListener('pointerup', trackPointerEnd, true);
      window.removeEventListener('pointercancel', trackPointerEnd, true);
      window.removeEventListener('blur', resetOnBlur);
      window.removeEventListener('focus', resetProbeBackoffOnReturn);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [viewportRef]);

  const releaseExternalFocus = () => {
    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body) return;
    if (viewportRef.current?.contains(active)) return;
    const tag = active.tagName;
    if (
      tag === 'INPUT' ||
      tag === 'SELECT' ||
      tag === 'TEXTAREA' ||
      tag === 'BUTTON' ||
      active.closest?.('[data-page-index]')
    ) {
      active.blur();
    }
  };

  // Start brush resizing drag
  const startBrushResize = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsResizingBrush(true);
    resizeOriginRef.current = { clientX: e.clientX, clientY: e.clientY };
    resizeStartSettingsRef.current = {
      size:
        tool === 'liquify' && liquifySettings
          ? liquifySettings.size
          : tool === 'retouch' && retouchSettings
            ? retouchSettings.size
            : usesFillBrush(tool, fillSettings)
              ? Math.max(2, Math.min(300, fillSettings?.brushSize ?? 24))
              : brushSettings.size,
      hardness:
        tool === 'retouch' && retouchSettings
          ? retouchSettings.hardness / 100
          : (brushSettings.hardness ?? 1.0),
    };
  };

  const modifierEyedropperCleanupRef = useRef<(() => void) | null>(null);
  const eyedropperOptionsRef = useRef<EyedropperSampleOptions>(getEyedropperOptions());

  // Sync Eyedropper sample source & area radius live for Alt / Right-Click / Barrel / Touch Long-Press eyedropper
  useEffect(() => {
    eyedropperOptionsRef.current = getEyedropperOptions();
    if (typeof window === 'undefined') return;
    const handleOptionsChange = (ev: Event) => {
      const detail = (ev as CustomEvent<Partial<EyedropperSampleOptions>>).detail;
      if (detail && typeof detail === 'object') {
        eyedropperOptionsRef.current = sanitizeEyedropperOptions(
          detail,
          eyedropperOptionsRef.current
        );
      } else {
        eyedropperOptionsRef.current = getEyedropperOptions();
      }
    };
    const handleStorage = (ev: StorageEvent) => {
      if (ev.key === EYEDROPPER_OPTIONS_STORAGE_KEY) {
        eyedropperOptionsRef.current = getEyedropperOptions();
      }
    };
    window.addEventListener(EYEDROPPER_OPTIONS_CHANGE_EVENT, handleOptionsChange);
    window.addEventListener('ink:eyedropper-options-changed', handleOptionsChange);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(EYEDROPPER_OPTIONS_CHANGE_EVENT, handleOptionsChange);
      window.removeEventListener('ink:eyedropper-options-changed', handleOptionsChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, []);

  const cancelActiveDomStroke = (source?: {
    clientX?: number;
    clientY?: number;
    currentTarget?: EventTarget | null;
    target?: EventTarget | null;
  }) => {
    const activeId = activeDomPointerIdRef.current;
    if (activeId === null) return;
    activeDomPointerIdRef.current = null;
    uiStoreActions.setIsDrawing(false);
    const vp = viewportRef.current;
    const targetEl = (source?.currentTarget ?? source?.target ?? vp) as HTMLElement | null;
    try {
      if (targetEl?.hasPointerCapture?.(activeId)) {
        targetEl.releasePointerCapture(activeId);
      }
    } catch {
      // Ignore synthetic capture release errors
    }
    const cancelEv = {
      type: 'pointercancel',
      pointerId: activeId,
      pointerType: 'touch',
      clientX: source?.clientX ?? 0,
      clientY: source?.clientY ?? 0,
      button: 0,
      buttons: 0,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      target: targetEl,
      currentTarget: targetEl,
      preventDefault: () => {},
      stopPropagation: () => {},
    } as unknown as React.PointerEvent<HTMLElement>;
    onPointerUp(cancelEv);
  };

  // The pen touched down: whatever a finger or a resting palm had started on the canvas stops.
  yieldTouchToPenRef.current = (source) => {
    if (activeTouchIdsRef.current.size === 0) return;
    if (getPalmRejectionMode() === 'off') return;
    touchLongPressCleanupRef.current?.();
    touchLongPressCleanupRef.current = null;
    navigation?.cancelActiveNavDrag?.();
    if (source === 'native') {
      // The engine already ended the finger stroke when the pen stroke began, and the stroke it
      // runs now is the pen's: only drop the session on this side.
      cancelActiveNativeTouchStroke(undefined, false);
    }
    const domPointerId = activeDomPointerIdRef.current;
    if (domPointerId !== null && activeTouchIdsRef.current.has(domPointerId)) {
      cancelActiveDomStroke();
    }
    activeTouchIdsRef.current.clear();
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleTouchOpenQuickPalette = (ev: Event) => {
      const detail = (ev as CustomEvent<{ clientX?: number; clientY?: number }>).detail;
      const vp = viewportRef.current;
      if (!vp) return;
      const rect = vp.getBoundingClientRect();
      const rawX =
        typeof detail?.clientX === 'number' && Number.isFinite(detail.clientX)
          ? detail.clientX - rect.left
          : rect.width * 0.5 - 95;
      const rawY =
        typeof detail?.clientY === 'number' && Number.isFinite(detail.clientY)
          ? detail.clientY - rect.top
          : rect.height * 0.5 - 65;
      const x = Math.max(12, Math.min(Math.max(12, rect.width - 210), rawX));
      const y = Math.max(12, Math.min(Math.max(12, rect.height - 150), rawY));
      setQuickPalettePos({ x, y });
    };
    window.addEventListener('ink:touch-open-quick-palette', handleTouchOpenQuickPalette);
    return () => {
      window.removeEventListener('ink:touch-open-quick-palette', handleTouchOpenQuickPalette);
      touchLongPressCleanupRef.current?.();
      touchLongPressCleanupRef.current = null;
      modifierEyedropperCleanupRef.current?.();
      modifierEyedropperCleanupRef.current = null;
    };
  }, [setQuickPalettePos, viewportRef]);

  // Start continuous eyedropper sampling for modifier buttons (Right Click / Alt / Barrel / Touch Long-Press)
  const startEyedropperSession = (
    pointerId: number,
    startClientX: number,
    startClientY: number
  ) => {
    if (!onSampleColor || !viewportRef.current) return;

    modifierEyedropperCleanupRef.current?.();

    const initialColor = useToolStore.getState().primaryColor;
    let lastClientX = startClientX;
    let lastClientY = startClientY;
    let moveRafId: number | null = null;
    let disposed = false;

    const sampleAtClient = (
      clientX: number,
      clientY: number,
      commit: boolean,
      immediate: boolean
    ) => {
      const vp = viewportRef.current;
      if (!vp) return;
      const rect = vp.getBoundingClientRect();
      const cam = navigation
        ? navigation.getCameraState()
        : { pan, zoom, rotation, flipX, flipY };
      const pt = screenToCanvas(
        clientX,
        clientY,
        rect,
        cam.pan,
        cam.zoom,
        cam.rotation,
        dimensions,
        cam.flipX,
        cam.flipY
      );
      if (!commit) {
        dispatchEyedropperLoupe({
          active: true,
          x: clientX,
          y: clientY,
          sampledColor: useToolStore.getState().primaryColor,
          currentColor: initialColor,
        });
      }
      const liveOpts = eyedropperOptionsRef.current;
      onSampleColor(pt, commit, {
        clientX,
        clientY,
        immediate,
        currentColor: initialColor,
        sampleAllLayers: liveOpts.sampleAllLayers,
        sampleRadius: liveOpts.sampleRadius,
      });
    };

    dispatchEyedropperLoupe({
      active: true,
      x: lastClientX,
      y: lastClientY,
      sampledColor: initialColor,
      currentColor: initialColor,
    });
    sampleAtClient(lastClientX, lastClientY, false, true);

    const handleMove = (ev: PointerEvent) => {
      if (disposed) return;
      if (typeof ev.pointerId === 'number' && ev.pointerId !== pointerId) return;
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      dispatchEyedropperLoupe({
        active: true,
        x: lastClientX,
        y: lastClientY,
        sampledColor: useToolStore.getState().primaryColor,
        currentColor: initialColor,
      });
      if (typeof requestAnimationFrame === 'function') {
        if (moveRafId === null) {
          moveRafId = requestAnimationFrame(() => {
            moveRafId = null;
            if (!disposed) {
              sampleAtClient(lastClientX, lastClientY, false, true);
            }
          });
        }
      } else {
        sampleAtClient(lastClientX, lastClientY, false, true);
      }
    };

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      if (moveRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(moveRafId);
        moveRafId = null;
      }
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleCancel);
      window.removeEventListener('blur', handleCancel);
      dispatchEyedropperLoupe({
        active: false,
        x: lastClientX,
        y: lastClientY,
        sampledColor: useToolStore.getState().primaryColor,
        currentColor: initialColor,
      });
      if (modifierEyedropperCleanupRef.current === cleanup) {
        modifierEyedropperCleanupRef.current = null;
      }
    };

    const handleUp = (ev: PointerEvent) => {
      if (typeof ev.pointerId === 'number' && ev.pointerId !== pointerId) return;
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      sampleAtClient(lastClientX, lastClientY, true, true);
      cleanup();
    };

    const handleCancel = (ev?: Event) => {
      if (
        ev &&
        'pointerId' in ev &&
        typeof (ev as PointerEvent).pointerId === 'number' &&
        (ev as PointerEvent).pointerId !== pointerId
      ) {
        return;
      }
      cleanup();
    };

    modifierEyedropperCleanupRef.current = cleanup;
    window.addEventListener('pointermove', handleMove, { passive: true });
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleCancel);
    window.addEventListener('blur', handleCancel);
  };

  const startModifierEyedropper = (e: React.PointerEvent) => {
    if (!onSampleColor || !viewportRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    startEyedropperSession(e.pointerId, e.clientX, e.clientY);
  };

  // Configurable touch long-press (Eyedropper or Quick Palette, stationary single finger) (#5.8)
  const armTouchLongPress = (e: React.PointerEvent<HTMLElement>) => {
    const tg = useUiStore.getState().appSettings.touchGestures;
    const action = tg.longPressAction;
    if (action === 'disable') return;
    if (action === 'eyedropper' && (!onSampleColor || !viewportRef.current || tool === 'pipette')) {
      return;
    }
    if (!viewportRef.current) return;

    touchLongPressCleanupRef.current?.();
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const delayMs =
      typeof tg.longPressDelayMs === 'number' && Number.isFinite(tg.longPressDelayMs)
        ? Math.max(250, Math.min(1000, tg.longPressDelayMs))
        : TOUCH_LONG_PRESS_EYEDROPPER_MS;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const disarm = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', onOtherDown, true);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onEnd, true);
      window.removeEventListener('blur', disarm);
      if (touchLongPressCleanupRef.current === disarm) {
        touchLongPressCleanupRef.current = null;
      }
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > TOUCH_LONG_PRESS_MAX_MOVE_PX) {
        disarm();
      }
    };

    const onOtherDown = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch' && ev.pointerId !== pointerId) {
        disarm();
      }
    };

    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) {
        disarm();
      }
    };

    timerId = setTimeout(() => {
      timerId = null;
      disarm();
      if (
        isCanvasMultiTouchActive() ||
        activeTouchIdsRef.current.size >= 2 ||
        isWorkspaceInteractionActive()
      ) {
        return;
      }
      navigation?.cancelActiveNavDrag?.();
      if (activeNativeTouchPointerIdRef.current === pointerId) {
        cancelActiveNativeTouchStroke();
      }
      if (activeDomPointerIdRef.current === pointerId) {
        cancelActiveDomStroke({
          clientX: startX,
          clientY: startY,
          currentTarget: viewportRef.current,
          target: viewportRef.current,
        });
      }
      restoreTouchSwappedTool();
      if (action === 'quick-palette') {
        const vp = viewportRef.current;
        if (vp) {
          const rect = vp.getBoundingClientRect();
          const x = Math.max(12, Math.min(Math.max(12, rect.width - 210), startX - rect.left));
          const y = Math.max(12, Math.min(Math.max(12, rect.height - 150), startY - rect.top));
          setQuickPalettePos({ x, y });
        }
      } else {
        startEyedropperSession(pointerId, startX, startY);
      }
    }, delayMs);

    touchLongPressCleanupRef.current = disarm;
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerdown', onOtherDown, true);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onEnd, true);
    window.addEventListener('blur', disarm);
  };

  // Open floating Quick Palette near cursor when mapped to 'quick-palette'
  const openQuickPaletteAt = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const vp = viewportRef.current;
    if (!vp) return;
    const rect = vp.getBoundingClientRect();
    const x = Math.max(12, Math.min(rect.width - 210, e.clientX - rect.left));
    const y = Math.max(12, Math.min(rect.height - 150, e.clientY - rect.top));
    setQuickPalettePos({ x, y });
  };

  // Dispatch a resolved ModifierAction; returns true if the event was consumed
  const dispatchModifierAction = (
    action: ModifierAction,
    e: React.PointerEvent<HTMLElement>,
    allowDrawingPassThrough: boolean
  ): boolean => {
    switch (action) {
      case 'pan':
        e.stopPropagation();
        onStartPan(e);
        return true;
      case 'rotate':
        e.stopPropagation();
        onStartRotate(e);
        return true;
      case 'zoom-drag':
        if (onStartZoomDrag) {
          e.stopPropagation();
          onStartZoomDrag(e);
          return true;
        }
        return false;
      case 'brush-size':
        startBrushResize(e);
        return true;
      case 'eyedropper':
        if (
          allowDrawingPassThrough &&
          e.button === 0 &&
          e.altKey &&
          (tool === 'transform' ||
            (tool === 'retouch' && retouchSettings?.mode === 'clone-stamp') ||
            tool === 'pen' ||
            tool === '3d')
        ) {
          return false;
        }
        if (e.button !== 0 || !allowDrawingPassThrough) {
          startModifierEyedropper(e);
          return true;
        }
        // When button 0 + Alt is held, GlobalShortcutListener already switched tool to pipette,
        // or if not, sample directly via startModifierEyedropper
        if (tool !== 'pipette') {
          startModifierEyedropper(e);
          return true;
        }
        return false;
      case 'temp-eraser': {
        if (!allowDrawingPassThrough) return false;
        const cur = useToolStore.getState().tool;
        if (cur !== 'eraser') {
          tempEraserPrevToolRef.current = cur;
          toolStoreActions.selectTool('eraser');
        }
        return false; // let stroke begin on eraser
      }
      case 'undo':
        e.preventDefault();
        e.stopPropagation();
        onUndo?.();
        return true;
      case 'swap-colors':
        e.preventDefault();
        e.stopPropagation();
        onSwapColors?.();
        return true;
      case 'quick-palette':
        openQuickPaletteAt(e);
        return true;
      case 'straight-line':
      case 'none':
      default:
        return false;
    }
  };

  // Native DX12 engine owns Space+drag (pan/rotate/zoom-drag) directly at 120–240 Hz for
  // both mouse (WH_MOUSE_LL) and stylus (WinTab/Windows Ink). Skip duplicate JS drag loops
  // so WebView2 never fights Rust over camera coordinates.
  const isNativeOwnedSpaceNav = (
    resolved: { slot: string; action: ModifierAction },
    e: React.PointerEvent<HTMLElement>
  ): boolean => {
    if (!nativeCanvasActive || e.pointerType === 'touch') return false;
    if (
      resolved.slot !== 'space' &&
      resolved.slot !== 'shiftSpace' &&
      resolved.slot !== 'ctrlSpace' &&
      resolved.slot !== 'altSpace'
    ) {
      return false;
    }
    return (
      resolved.action === 'pan' ||
      resolved.action === 'rotate' ||
      resolved.action === 'zoom-drag'
    );
  };

  const isTouchPanOnlyEnabledForActiveDoc = (): boolean => {
    const appSettings = useUiStore.getState().appSettings;
    const docState = useDocumentStore.getState();
    const activeDoc = docState.activeDocumentId
      ? docState.documents.find((d) => d.id === docState.activeDocumentId)
      : undefined;
    const isNotebookOrPdf =
      activeDoc?.notebook != null || hasPdfLinkedLayers(activeDoc?.layers);
    return resolveEffectiveTouchPanOnly(appSettings?.touchPanOnly, isNotebookOrPdf);
  };

  // Viewport background pointer down (fallback if an unstopped event bubbles past interaction surface)
  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || isWorkspaceInteractionActive()) return;
    releaseExternalFocus();
    if (quickPalettePos) setQuickPalettePos(null);

    if (e.pointerType === 'touch' && e.button === 0 && isTouchPanOnlyEnabledForActiveDoc()) {
      if (e.isPrimary && !activeTouchIdsRef.current.has(e.pointerId)) {
        activeTouchIdsRef.current.clear();
      }
      activeTouchIdsRef.current.add(e.pointerId);
      const touchNowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const multiTouchActive = activeTouchIdsRef.current.size >= 2 || isCanvasMultiTouchActive();
      const touchGestures = useUiStore.getState().appSettings.touchGestures;
      if (
        !shouldRejectTouchNavigation({
          pointerType: e.pointerType,
          mode: touchGestures.palmRejection,
          nowMs: touchNowMs,
          isPenInContact: getPenActivity().inContact,
          lastPenContactEndMs: getPenActivity().lastContactEndMs,
          contactWidth: e.width,
          contactHeight: e.height,
          isMultiTouchActive: multiTouchActive,
        })
      ) {
        e.preventDefault();
        e.stopPropagation();
        armTouchLongPress(e);
        onStartPan(e);
        return;
      }
    }

    const uiState = useUiStore.getState();
    const modSettings = uiState.appSettings.modifierKeys;
    const activeModTool = uiState.isResizeCanvasModalOpen ? undefined : tool;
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
      modSettings,
      activeModTool
    );
    if (resolved) {
      if (useUiStore.getState().isResizeCanvasModalOpen) {
        if (
          resolved.action === 'pan' ||
          resolved.action === 'rotate' ||
          resolved.action === 'zoom-drag'
        ) {
          dispatchModifierAction(resolved.action, e, false);
        }
        return;
      }
      if (isNativeOwnedSpaceNav(resolved, e)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.pointerType === 'pen') {
          beginNativeWebviewPenBridge(e, true);
        }
        return;
      }
      if (dispatchModifierAction(resolved.action, e, false)) {
        return;
      }
    }
  };

  // Canvas pointer down: resolve Modifier Key Settings first, otherwise dispatch drawing/tool stroke
  // Works uniformly across both the paper area and the surrounding viewport pasteboard (CSP-style).
  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (isWorkspaceInteractionActive()) return;
    releaseExternalFocus();
    if (quickPalettePos) setQuickPalettePos(null);

    const uiState = useUiStore.getState();
    const modSettings = uiState.appSettings.modifierKeys;
    const activeModTool = uiState.isResizeCanvasModalOpen ? undefined : tool;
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
      modSettings,
      activeModTool
    );

    if (resolved) {
      if (useUiStore.getState().isResizeCanvasModalOpen) {
        if (
          resolved.action === 'pan' ||
          resolved.action === 'rotate' ||
          resolved.action === 'zoom-drag'
        ) {
          if (dispatchModifierAction(resolved.action, e, false)) {
            if (e.pointerType === 'pen') ignoredPenPointerIdsRef.current.add(e.pointerId);
            return;
          }
        }
        if (e.pointerType === 'pen') ignoredPenPointerIdsRef.current.add(e.pointerId);
        return;
      }
      if (isNativeOwnedSpaceNav(resolved, e)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.pointerType === 'pen') {
          beginNativeWebviewPenBridge(e, true);
        }
        return;
      }
      if (dispatchModifierAction(resolved.action, e, true)) {
        if (e.pointerType === 'pen') ignoredPenPointerIdsRef.current.add(e.pointerId);
        return;
      }
    }

    if (useUiStore.getState().isResizeCanvasModalOpen) {
      if (e.pointerType === 'pen') ignoredPenPointerIdsRef.current.add(e.pointerId);
      return;
    }

    // Continuous Scroll — pen/mouse pointerdown landing inside a visible
    // neighbor page seamlessly activates that page (0-px frozen viewport)
    // BEFORE any drawing state is set; the event is consumed so the tap
    // never starts a stroke on the outgoing page.
    if (
      onNeighborPointerDown &&
      (e.pointerType === 'pen' || e.pointerType === 'mouse') &&
      e.button === 0 &&
      onNeighborPointerDown(e.clientX, e.clientY)
    ) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    if (e.pointerType === 'pen') {
      const hadActiveTouch = activeTouchIdsRef.current.size > 0;
      notePenActivity('down');
      // Palm / pen priority: if a pen lands while a 1-finger touch pan is active
      // (and `yieldTouchToPenRef` didn't already cancel it, e.g. palmRejection === 'off'),
      // cancel the touch pan cleanly so the pen draws immediately.
      if (hadActiveTouch && activeTouchIdsRef.current.size > 0) {
        touchLongPressCleanupRef.current?.();
        touchLongPressCleanupRef.current = null;
        navigation?.cancelActiveNavDrag?.();
      }
      restoreTouchSwappedTool();
    } else if (e.pointerType === 'touch') {
      // Per W3C Pointer Events, `isPrimary === true` on touch pointerdown starts a fresh contact
      // cluster; clear any orphaned IDs whose pointerup/pointercancel was dropped by the OS.
      if (e.isPrimary && !activeTouchIdsRef.current.has(e.pointerId)) {
        activeTouchIdsRef.current.clear();
      }
      activeTouchIdsRef.current.add(e.pointerId);
      if (activeTouchIdsRef.current.size >= 2 || isCanvasMultiTouchActive()) {
        touchLongPressCleanupRef.current?.();
        touchLongPressCleanupRef.current = null;
        navigation?.cancelActiveNavDrag?.();
        cancelActiveNativeTouchStroke(e);
        cancelActiveDomStroke(e);
        restoreTouchSwappedTool();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }

    const isPenEraserContact =
      e.pointerType === 'pen' && (e.button === 5 || (e.button === 0 && (e.buttons & 32) !== 0));
    if (e.button === 0 || (e.pointerType === 'pen' && e.button === 5)) {
      e.preventDefault();
      e.stopPropagation();
    } else {
      if (e.pointerType === 'pen') ignoredPenPointerIdsRef.current.add(e.pointerId);
      if (e.pointerType === 'touch') activeTouchIdsRef.current.delete(e.pointerId);
      return;
    }

    // Single-finger touch gesture & dual pen/finger tool dispatch
    let effectiveTool: ToolType = tool;
    let touchToolSwapped = false;
    const touchGestures = useUiStore.getState().appSettings.touchGestures;

    if (e.pointerType === 'touch') {
      const touchPanOnly = isTouchPanOnlyEnabledForActiveDoc();
      const singleAction = touchPanOnly
        ? 'move-canvas'
        : resolveEffectiveSingleSwipeAction(touchGestures);
      const touchNowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const multiTouchActive = activeTouchIdsRef.current.size >= 2 || isCanvasMultiTouchActive();
      const isDrawingSingleAction =
        singleAction === 'same-tool' || singleAction === 'different-tool';

      if (!isDrawingSingleAction) {
        // For 1-finger navigation / eyedropper / disable: reject active simultaneous pen contact
        // and large palm areas (> 56 px), without blocking for 2.5 s after lifting or hovering pen.
        if (
          shouldRejectTouchNavigation({
            pointerType: e.pointerType,
            mode: touchGestures.palmRejection,
            nowMs: touchNowMs,
            isPenInContact: getPenActivity().inContact,
            lastPenContactEndMs: getPenActivity().lastContactEndMs,
            contactWidth: e.width,
            contactHeight: e.height,
            isMultiTouchActive: multiTouchActive,
          })
        ) {
          activeTouchIdsRef.current.delete(e.pointerId);
          return;
        }

        if (singleAction === 'disable') {
          armTouchLongPress(e);
          return;
        }
        if (singleAction === 'move-canvas') {
          armTouchLongPress(e);
          onStartPan(e);
          return;
        }
        if (singleAction === 'rotate-canvas') {
          armTouchLongPress(e);
          onStartRotate(e);
          return;
        }
        if (singleAction === 'zoom-canvas') {
          armTouchLongPress(e);
          if (onStartZoomDrag) {
            onStartZoomDrag(e);
          }
          return;
        }
        if (singleAction === 'eyedropper') {
          startEyedropperSession(e.pointerId, e.clientX, e.clientY);
          return;
        }
      }

      // Tool drawing mode ('same-tool' or 'different-tool'): enforce full palm rejection
      // (including configurable penProximityGuardMs and 'pen-only' mode) uniformly across
      // BOTH native DX12 brushes and DOM tools (#7.20).
      if (
        shouldRejectTouchDrawingStroke({
          pointerType: e.pointerType,
          tool: effectiveTool,
          mode: touchGestures.palmRejection,
          penProximityGuardMs: touchGestures.penProximityGuardMs,
          nowMs: touchNowMs,
          lastPenActivityMs: getPenActivity().lastActivityMs,
          isPenInContact: getPenActivity().inContact,
          contactWidth: e.width,
          contactHeight: e.height,
          isMultiTouchActive: multiTouchActive,
          stylusOnlyDrawing: Boolean(
            useUiStore.getState().appSettings?.stylusOnlyDrawing
          ),
        })
      ) {
        // Do not keep a rejected palm touch in `activeTouchIdsRef` (tablets frequently omit pointerup for rejected palms)
        activeTouchIdsRef.current.delete(e.pointerId);
        return;
      }

      if (singleAction === 'different-tool' && effectiveTool !== 'transform') {
        const desiredFingerTool = touchGestures.fingerTool;
        const currentLiveTool = useToolStore.getState().tool;
        if (desiredFingerTool && desiredFingerTool !== currentLiveTool) {
          touchSwappedPrevToolRef.current = currentLiveTool;
          toolStoreActions.selectTool(desiredFingerTool);
          effectiveTool = desiredFingerTool;
          touchToolSwapped = true;
        }
      }

      if (activeTouchIdsRef.current.size === 1) {
        armTouchLongPress(e);
      }
    }

    const isSelectionNativeTool =
      effectiveTool === 'select-pen' || effectiveTool === 'select-eraser';
    const isTouchSwapBlockedByCollabOrLock =
      touchToolSwapped &&
      !isSelectionNativeTool &&
      (Boolean(activeLayer?.locked) ||
        (multiplayerService.isConnected() && multiplayerService.getLocalRole() === 'viewer'));

    const isNativeOwned = touchToolSwapped
      ? nativeCanvasActive &&
        !isTouchSwapBlockedByCollabOrLock &&
        (activeLayer !== undefined
          ? canNativeEngineHandleBrush(
              effectiveTool,
              useToolStore.getState().brushSettings,
              activeLayer,
              isMaskMode
            )
          : isNativeStrokeTool(effectiveTool))
      : (nativeStrokeOwned ??
        (nativeCanvasActive &&
          isNativeStrokeTool(effectiveTool) &&
          // Vector layers are DOM-owned: the native engine renders raster
          // pixels only and cannot commit VectorStrokes. Routing a vector
          // stroke through the pen bridge skips the live preview AND paints
          // a raster brush mark instead of vector ink.
          activeLayer?.type !== 'vector'));

    // When native DX12 `ink-engine` owns Brush/Decoration/Eraser strokes directly via lock-free SPSC
    // rings (WinTab/Windows Ink/native mouse/native touch), notify BOTH recoveryService and
    // uiStoreActions.setIsDrawing so checkpoints pause AND Focus Mode fades immediately (#5.9).
    if (isNativeOwned) {
      recoveryService.notifyNativeStrokeStart();
      if (!isSelectionNativeTool) onNativeStrokeStart?.();
      if (!useUiStore.getState().isDrawing) {
        uiStoreActions.setIsDrawing(true);
      }
      if (e.pointerType === 'pen') {
        beginNativeWebviewPenBridge(e);
      } else if (e.pointerType === 'mouse' && isWebEngineMode()) {
        // Web has no native OS mouse hook (Tauri desktop feeds the engine via a
        // low-level mouse hook); route mouse strokes through the pen bridge so
        // browser/mouse input draws like the stylus path.
        beginNativeWebviewPenBridge(e);
      } else if (e.pointerType === 'touch') {
        artworkTimeTracker.recordArtworkAction();
        beginNativeWebviewTouchBridge(
          e,
          effectiveTool,
          touchToolSwapped,
          touchGestures.enableTouchGestures
        );
      }
      return;
    }

    if (isPenEraserContact) {
      const cur = useToolStore.getState().tool;
      if (cur !== 'eraser') {
        tempEraserPrevToolRef.current = cur;
        toolStoreActions.selectTool('eraser');
      }
    }

    // Capture pointer uniformly on the full-viewport interaction surface so dragging past any
    // canvas edge (or even outside the window) never cuts off frames, strokes, selections, or shapes.
    try {
      (e.currentTarget as HTMLElement)?.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore synthetic pointer capture errors
    }

    const coalesced = extractCoalescedEvents(e);
    (e as any).coalescedEvents = coalesced;
    if (e.nativeEvent) {
      (e.nativeEvent as any).coalescedEvents = coalesced;
    }
    artworkTimeTracker.recordArtworkAction();
    activeDomPointerIdRef.current = e.pointerId;
    uiStoreActions.setIsDrawing(true);
    onPointerDown(e, coalesced);
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    // Web mouse strokes ride the pen bridge (see handleCanvasPointerDown).
    const isWebMouseStroke = e.pointerType === 'mouse' && isWebEngineMode();
    if (
      activeNativePenPointerIdRef.current === e.pointerId &&
      (e.pointerType === 'pen' || isWebMouseStroke)
    ) {
      e.preventDefault();
      const hasLivePressure =
        typeof e.pressure === 'number' && Number.isFinite(e.pressure) && e.pressure > 0.01;
      if (typeof e.buttons === 'number' && e.buttons === 0 && !hasLivePressure) {
        // Phase 3 — a cross-page handoff is in flight: the handoff sequence
        // owns the stroke end (destination replay + phase 3). Mark the pen-up
        // pending and clear the bridge pointer state WITHOUT sending phase 3.
        const xState = crossPageStrokeRef.current;
        if (xState && xState.pointerId === e.pointerId) {
          xState.penUpPending = true;
          clearNativePenFallbackEndListener();
          activeNativePenPointerIdRef.current = null;
          activeNativePenIsNavRef.current = false;
          activeNativePenAcceptedRef.current = false;
          const target = (e.currentTarget as HTMLElement | null) ?? activeNativePenTargetRef.current;
          activeNativePenTargetRef.current = null;
          try {
            if (target?.hasPointerCapture?.(e.pointerId)) {
              target.releasePointerCapture(e.pointerId);
            }
          } catch {
            // Ignore synthetic capture release errors
          }
          return;
        }
        endNativeWebviewPenBridge(e);
        recoveryService.notifyNativeStrokeEnd();
        if (useUiStore.getState().isDrawing) {
          uiStoreActions.setIsDrawing(false);
        }
        if (tempEraserPrevToolRef.current !== null) {
          const prev = tempEraserPrevToolRef.current;
          tempEraserPrevToolRef.current = null;
          toolStoreActions.selectTool(prev);
        }
        return;
      }
      const mods = {
        spaceKey: isSpaceDown,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
      };
      const samples: NativeWebviewPenSample[] = activeNativePenIsNavRef.current
        ? [buildNativeWebviewPenSample(e, 2, mods)]
        : (() => {
            const coalesced = extractCoalescedEvents(e);
            return coalesced.length > 0
              ? coalesced.map((ev) => buildNativeWebviewPenSample(ev, 2, mods))
              : [buildNativeWebviewPenSample(e, 2, mods)];
          })();
      // Phase 3 — cross-page stroke routing: in-page batches pass through
      // byte-identical (same reference); a page crossing buffers the tail and
      // starts the handoff sequence; the buffering window forwards nothing.
      const routed = routePenSamplesAcrossPages(samples, e.pointerId);
      if (routed.length > 0) {
        forwardNativeWebviewPenSamples(routed, false);
      }
      return;
    }
    if (activeNativeTouchPointerIdRef.current === e.pointerId && e.pointerType === 'touch') {
      if (isCanvasMultiTouchActive() || activeTouchIdsRef.current.size >= 2) {
        cancelActiveNativeTouchStroke(e);
        return;
      }
      e.preventDefault();
      const liveTool = useToolStore.getState().tool;
      const isEraser = liveTool === 'eraser';
      const coalesced = extractCoalescedEvents(e);
      const samples: NativeWebviewTouchSample[] =
        coalesced.length > 0
          ? coalesced.map((ev) => buildNativeWebviewTouchSample(ev, 2, isEraser))
          : [buildNativeWebviewTouchSample(e, 2, isEraser)];

      if (activeNativeTouchDisambigTimerRef.current !== null) {
        activeNativeTouchPendingSamplesRef.current.push(...samples);
        const start = activeNativeTouchStartRef.current;
        if (
          start &&
          Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) >=
            TOUCH_MULTITOUCH_DISAMBIG_MOVE_PX
        ) {
          flushBufferedNativeTouchSamples();
        }
      } else {
        forwardNativeWebviewTouchSamples(samples);
      }
      return;
    }
    if (isWorkspaceInteractionActive() || useUiStore.getState().isResizeCanvasModalOpen) return;
    if (modifierEyedropperCleanupRef.current !== null) return;
    if (isCanvasMultiTouchActive() || activeTouchIdsRef.current.size >= 2) return;
    if (
      e.pointerType === 'touch' &&
      activeDomPointerIdRef.current !== null &&
      activeDomPointerIdRef.current !== e.pointerId
    ) {
      return;
    }
    const isNativeOwned = nativeStrokeOwned ??
      (nativeCanvasActive &&
        isNativeStrokeTool(tool) &&
        activeLayer?.type !== 'vector');
    if (isNativeOwned && activeDomPointerIdRef.current !== e.pointerId) {
      if (e.pointerType === 'pen') {
        if (!isPenEventInContact(e)) {
          // Forward rAF-coalesced stylus hover into DX12 when Windows Ink over WebView2 is active
          // so the GPU brush tip follows the hovering stylus with live tilt/twist rotation.
          if (e.buttons === 0) {
            scheduleNativeWebviewPenHover(e);
          }
        } else if (
          activeNativePenPointerIdRef.current === null &&
          !ignoredPenPointerIdsRef.current.has(e.pointerId)
        ) {
          // If WebView2 swallowed `pointerdown` during window activation / focus handoff,
          // seamlessly adopt the first in-contact `pointermove` as a fresh native pen stroke
          // instead of silently dropping the stroke until a mouse click occurs.
          const uiState = useUiStore.getState();
          const modSettings = uiState.appSettings.modifierKeys;
          const syntheticButton = (e.buttons & 32) !== 0 ? 5 : 0;
          const resolved = resolvePointerModifierAction(
            {
              button: syntheticButton,
              pointerType: e.pointerType,
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
              shiftKey: e.shiftKey,
              altKey: e.altKey,
              isSpaceDown,
            },
            modSettings,
            uiState.isResizeCanvasModalOpen ? undefined : tool
          );
          const isSpaceNav = resolved ? isNativeOwnedSpaceNav(resolved, e) : false;
          const isBlockingModifier =
            resolved !== null &&
            !isSpaceNav &&
            resolved.action !== 'none' &&
            resolved.action !== 'straight-line' &&
            resolved.action !== 'temp-eraser';
          if (!isBlockingModifier) {
            e.preventDefault();
            releaseExternalFocus();
            notePenActivity('down');
            if (isSpaceNav) {
              beginNativeWebviewPenBridge(e, true);
            } else {
              recoveryService.notifyNativeStrokeStart();
              if (!useUiStore.getState().isDrawing) {
                uiStoreActions.setIsDrawing(true);
              }
              beginNativeWebviewPenBridge(e, false);
            }
          }
        }
      }
      return;
    }
    const coalesced = extractCoalescedEvents(e);
    const predicted = extractPredictedEvents(e);
    (e as any).coalescedEvents = coalesced;
    (e as any).predictedEvents = predicted;
    if (e.nativeEvent) {
      (e.nativeEvent as any).coalescedEvents = coalesced;
      (e.nativeEvent as any).predictedEvents = predicted;
    }
    onPointerMove(e, coalesced, predicted);
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLElement>) => {
    if (e.pointerType === 'touch') {
      activeTouchIdsRef.current.delete(e.pointerId);
    }
    // Phase 3 — a cross-page handoff is in flight: mark the pen-up pending;
    // the handoff sequence emits the destination stroke's phase 3 and runs
    // the end cleanup when the replay completes (or aborts). The bridge
    // pointer state is cleared here WITHOUT sending phase 3 (the orchestrator
    // owns the commit).
    const xState = crossPageStrokeRef.current;
    if (xState && xState.pointerId === e.pointerId) {
      xState.penUpPending = true;
      clearNativePenFallbackEndListener();
      activeNativePenPointerIdRef.current = null;
      activeNativePenIsNavRef.current = false;
      activeNativePenAcceptedRef.current = false;
      const target = (e.currentTarget as HTMLElement | null) ?? activeNativePenTargetRef.current;
      activeNativePenTargetRef.current = null;
      try {
        if (target?.hasPointerCapture?.(e.pointerId)) {
          target.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore synthetic capture release errors
      }
      return;
    }
    const endedNativePen = endNativeWebviewPenBridge(e);
    const endedNativeTouch = endNativeWebviewTouchBridge(e, false);
    const isTrackedDomStroke = activeDomPointerIdRef.current === e.pointerId;
    if (isTrackedDomStroke) {
      activeDomPointerIdRef.current = null;
    }
    if (
      (endedNativePen ||
        endedNativeTouch ||
        (nativeCanvasActive && isNativeStrokeTool(tool))) &&
      !isTrackedDomStroke
    ) {
      recoveryService.notifyNativeStrokeEnd();
      if (useUiStore.getState().isDrawing) {
        uiStoreActions.setIsDrawing(false);
      }
      if (tempEraserPrevToolRef.current !== null) {
        const prev = tempEraserPrevToolRef.current;
        tempEraserPrevToolRef.current = null;
        toolStoreActions.selectTool(prev);
      }
      restoreTouchSwappedTool();
      return;
    }
    if (!isTrackedDomStroke) {
      restoreTouchSwappedTool();
      return;
    }
    onPointerUp(e);
    uiStoreActions.setIsDrawing(false);
    try {
      const target = e.currentTarget as HTMLElement | null;
      if (target?.hasPointerCapture?.(e.pointerId)) {
        target.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore synthetic capture release errors
    }
    if (tempEraserPrevToolRef.current !== null) {
      const prev = tempEraserPrevToolRef.current;
      tempEraserPrevToolRef.current = null;
      toolStoreActions.selectTool(prev);
    }
    restoreTouchSwappedTool();
  };

  const handleCanvasPointerCancel = (e: React.PointerEvent<HTMLElement>) => {
    if (e.pointerType === 'touch' && activeNativeTouchPointerIdRef.current === e.pointerId) {
      activeTouchIdsRef.current.delete(e.pointerId);
      endNativeWebviewTouchBridge(e, true);
      return;
    }
    // Phase 3 — a cancelled cross-page stroke drops the buffered replay
    // (the origin stroke stays committed at the boundary).
    const xState = crossPageStrokeRef.current;
    if (xState && xState.pointerId === e.pointerId) {
      xState.cancelled = true;
      xState.penUpPending = true;
      clearNativePenFallbackEndListener();
      activeNativePenPointerIdRef.current = null;
      activeNativePenIsNavRef.current = false;
      activeNativePenAcceptedRef.current = false;
      const target = (e.currentTarget as HTMLElement | null) ?? activeNativePenTargetRef.current;
      activeNativePenTargetRef.current = null;
      try {
        if (target?.hasPointerCapture?.(e.pointerId)) {
          target.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore synthetic capture release errors
      }
      return;
    }
    handleCanvasPointerUp(e);
  };

  const handleCanvasLostPointerCapture = (e: React.PointerEvent<HTMLElement>) => {
    if (
      e.pointerType === 'pen' &&
      activeNativePenPointerIdRef.current === e.pointerId &&
      isPenEventInContact(e)
    ) {
      // WebView2 can emit a premature `lostpointercapture` during window activation / focus
      // handoff while the stylus tip is still pressed. Keep the active pen bridge stroke alive
      // and catch pen-up anywhere via a capture-phase window fallback listener.
      armNativePenFallbackEndListener(e.pointerId);
      return;
    }
    handleCanvasPointerCancel(e);
  };

  const handleCanvasPointerLeave = (e: React.PointerEvent<HTMLElement>) => {
    if (e.pointerType !== 'pen') return;
    cancelPendingNativePenHover();
    const isNativeOwned = nativeStrokeOwned ?? (nativeCanvasActive && isNativeStrokeTool(tool));
    if (isNativeOwned && activeNativePenPointerIdRef.current === null) {
      const sample = buildNativeWebviewPenSample(e, 4);
      sample.pressure = 0;
      forwardNativeWebviewPenSamples([sample], false);
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLElement>) => {
    const modSettings = useUiStore.getState().appSettings.modifierKeys;
    if (modSettings.rightClick !== 'none' || modSettings.stylusButton1 !== 'none') {
      e.preventDefault();
    }
  };

  return {
    releaseExternalFocus,
    startBrushResize,
    startModifierEyedropper,
    openQuickPaletteAt,
    dispatchModifierAction,
    handleViewportPointerDown,
    handleCanvasPointerDown,
    handleCanvasPointerMove,
    handleCanvasPointerUp,
    handleCanvasPointerCancel,
    handleCanvasLostPointerCapture,
    handleCanvasPointerLeave,
    handleContextMenu,
  };
}
