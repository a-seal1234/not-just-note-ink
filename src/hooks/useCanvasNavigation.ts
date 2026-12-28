import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { CanvasDimensions } from '../types/editor';
import { toolStoreActions, useToolStore, useUiStore } from '../stores';
import { stepBrushSizePreset } from '../utils/brushPresetManager';
import {
  detectShortcutPlatform,
  resolveHeldKeyModifierAction,
} from '../utils/shortcutManager';
import { dispatchActionToast } from '../utils/nativeEngineBridge';
import { clampPanToWorldClamp, type NotebookWorldClamp } from '../utils/notebookWorldCamera';
import { t } from '../i18n';
import { isWorkspaceInteractionActive } from '../utils/workspacePointerGuard';
import { recoveryService } from '../services/recoveryService';
import {
  applyTouchBrushSizeScrub,
  executeTouchGestureAction,
  getActiveTouchScrubBaseSize,
} from '../utils/touchGestureActions';
import { isPenBlockingTouchGestures, subscribePenContactStart } from '../utils/penActivity';

export const MIN_ZOOM = 0.001; // 0.1% — deep-zoom-out headroom (was 1%)
export const MAX_ZOOM = 256.0; // 25600% — deep-zoom-in headroom (was 3200%)

/** Debounce window (ms) before committing high-frequency camera updates to React UI state. */
export const NAV_STATE_COMMIT_DEBOUNCE_MS = 120;

/** Custom DOM event name dispatched on window whenever live camera transform changes. */
export const CAMERA_CHANGE_EVENT = 'ink-camera-change';

export interface CameraTransformState {
  pan: { x: number; y: number };
  zoom: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
}

export type CameraChangeSource = 'user' | 'resize' | 'programmatic' | 'native';

export interface CameraChangeMeta {
  source: CameraChangeSource;
}

export type CameraSubscriber = (camera: CameraTransformState, meta?: CameraChangeMeta) => void;

export interface CanvasNavigationHandle {
  zoomRef: React.MutableRefObject<number>;
  panRef: React.MutableRefObject<{ x: number; y: number }>;
  rotationRef: React.MutableRefObject<number>;
  flipXRef: React.MutableRefObject<boolean>;
  flipYRef: React.MutableRefObject<boolean>;
  getCameraState: () => CameraTransformState;
  subscribeCamera: (listener: CameraSubscriber) => () => void;
  setPanLive?: (pan: { x: number; y: number }, commit?: boolean) => void;
  setZoomLive?: (targetZoom: number, commit?: boolean) => void;
  setCameraLive?: (
    camera: Partial<CameraTransformState>,
    commit?: boolean,
    source?: CameraChangeSource
  ) => void;
  rotateBy?: (deltaDeg: number) => void;
  commitCameraState?: () => void;
  cancelActiveNavDrag?: () => void;
  /** Current canvas viewport size in CSS px (0x0 before first measurement). */
  getViewportSize?: () => { width: number; height: number };
}

export const ZOOM_PRESETS = [
  0.01,
  0.02,
  0.03,
  0.05,
  0.0625,
  0.0833,
  0.1,
  0.125,
  0.1667,
  0.25,
  0.3333,
  0.5,
  0.6667,
  0.75,
  1.0,
  1.25,
  1.5,
  2.0,
  3.0,
  4.0,
  6.0,
  8.0,
  12.0,
  16.0,
  24.0,
  32.0,
  48.0,
  64.0,
  128.0,
  256.0,
];

export const ROTATE_CURSOR_SVG = `data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32" fill="none"><path d="M16 5 A11 11 0 0 1 27 16 A11 11 0 0 1 24.5 22.5" stroke="%23ffffff" stroke-width="3.5" stroke-linecap="round"/><path d="M16 5 A11 11 0 0 1 27 16 A11 11 0 0 1 24.5 22.5" stroke="%231a1a1a" stroke-width="2" stroke-linecap="round"/><polygon points="25.5,18 28.5,24 22,24" fill="%231a1a1a" stroke="%23ffffff" stroke-width="1.5"/><path d="M16 27 A11 11 0 0 1 5 16 A11 11 0 0 1 7.5 9.5" stroke="%23ffffff" stroke-width="3.5" stroke-linecap="round"/><path d="M16 27 A11 11 0 0 1 5 16 A11 11 0 0 1 7.5 9.5" stroke="%231a1a1a" stroke-width="2" stroke-linecap="round"/><polygon points="6.5,14 3.5,8 10,8" fill="%231a1a1a" stroke="%23ffffff" stroke-width="1.5"/><circle cx="16" cy="16" r="2" fill="%231a1a1a" stroke="%23ffffff" stroke-width="1.5"/></svg>`;
export const ROTATE_CURSOR_CSS = `url('${ROTATE_CURSOR_SVG}') 16 16, crosshair`;

export const ROTATION_CENTER_DAMP_RADIUS = 64;

export const TRACKPAD_PINCH_GAIN = 0.0085;
export const MOUSE_WHEEL_ZOOM_GAIN = 0.0018;
export const ZOOM_SOFT_DETENT_THRESHOLD = 0.045;
export const ROTATION_DETENT_ENTER_DEG = 3.5;
export const ROTATION_DETENT_EXIT_DEG = 5.0;
export const TOUCH_TAP_MAX_DURATION_MS = 280;
export const TOUCH_TAP_MAX_MOVE_PX = 16;
export const TOUCH_TRANSFORM_MIN_PAN_PX = 8;
export const TOUCH_TRANSFORM_MIN_SCALE_DELTA = 0.05;
export const TOUCH_ROTATION_ENGAGE_DEG = 8;
export const TOUCH_PALM_MAX_CONTACT_PX = 56;
export const TOUCH_THREE_FINGER_SWIPE_ENGAGE_PX = 24;
export const TOUCH_QUICK_PINCH_MAX_DURATION_MS = 260;
export const TOUCH_QUICK_PINCH_FIT_RATIO = 0.65;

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
 * Matches `GlobalShortcutListener.tsx` & `useNativeEngineViewport.ts`: returns `true` ONLY
 * for free-text inputs (`<textarea>`, text `<input>`, `contentEditable`). Sliders, checkboxes,
 * radios, buttons, color pickers, and `<select>` dropdowns return `false` so Spacebar pan
 * and wheel zoom are never trapped.
 */
export function isEditableNavElement(el: Element | null): boolean {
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

export function isNonTextFocusableControl(el: Element | null): boolean {
  if (!el) return false;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'SELECT' || tag === 'BUTTON') return true;
  const role =
    typeof el.getAttribute === 'function' ? (el.getAttribute('role') || '').toLowerCase() : '';
  if (role === 'slider' || role === 'checkbox' || role === 'switch' || role === 'radio') {
    return true;
  }
  if (tag === 'INPUT') {
    const propType = (el as HTMLInputElement).type;
    const attrType = typeof el.getAttribute === 'function' ? el.getAttribute('type') : null;
    const inputType = ((typeof propType === 'string' && propType) || attrType || 'text').toLowerCase();
    return NON_TEXT_INPUT_TYPES.has(inputType);
  }
  return false;
}

export interface WheelGestureClassification {
  kind: 'pinch-zoom' | 'smooth-zoom' | 'pan' | 'brush-size';
  gain: number;
  isTrackpadPan: boolean;
}

/**
 * Distinguishes trackpad pinch (`ctrlKey` + small pixel deltas), trackpad two-finger scroll pan
 * (horizontal delta or sub-notch pixel deltas), and discrete mouse wheel notches cleanly.
 */
export function classifyWheelGesture(
  e: {
    deltaX: number;
    deltaY: number;
    deltaMode: number;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
  },
  wheelAction: 'zoom' | 'scroll' | 'brush-size',
  recentTrackpadPan: boolean = false
): WheelGestureClassification {
  const absX = Math.abs(e.deltaX || 0);
  const absY = Math.abs(e.deltaY || 0);

  if (e.ctrlKey || e.metaKey) {
    // Chromium/WebView2 trackpad pinch sends `ctrlKey: true`, `deltaMode: 0`, small fractional/sub-50 deltaY
    const isTrackpadPinch = e.ctrlKey && e.deltaMode === 0 && absY < 50;
    return {
      kind: isTrackpadPinch ? 'pinch-zoom' : 'smooth-zoom',
      gain: isTrackpadPinch ? TRACKPAD_PINCH_GAIN : MOUSE_WHEEL_ZOOM_GAIN,
      isTrackpadPan: false,
    };
  }

  if (wheelAction === 'brush-size') {
    return { kind: 'brush-size', gain: 0, isTrackpadPan: false };
  }

  if (wheelAction === 'scroll') {
    return { kind: 'pan', gain: 1, isTrackpadPan: false };
  }

  // Default `zoom` mode: detect precision trackpad two-finger scroll pan vs discrete mouse wheel.
  // Never classify large fractional mouse-wheel notches (e.g. -90.909px at 110% UI scale / 125%-175% DPI)
  // as trackpad pan solely because deltaY is non-integer: require strictly small pixel magnitude (< 40px).
  const hasHorizontal = absX > 0.01;
  const isSmallPixelDelta = e.deltaMode === 0 && absY > 0 && absY < 40;
  const isMomentumTail = recentTrackpadPan && e.deltaMode === 0 && absY < 80;
  if (hasHorizontal || isSmallPixelDelta || isMomentumTail) {
    return { kind: 'pan', gain: 1, isTrackpadPan: true };
  }

  return { kind: 'smooth-zoom', gain: MOUSE_WHEEL_ZOOM_GAIN, isTrackpadPan: false };
}

/**
 * Applies a subtle soft detent near 100% zoom so scrolling near 1.0 lands cleanly on exact 100%,
 * while allowing the subsequent notch to move effortlessly past 100%.
 */
export function applyZoomSoftDetent(
  prevRawZoom: number,
  nextRawZoom: number
): { zoom: number; snappedTo100: boolean } {
  const wasAt100 = Math.abs(prevRawZoom - 1.0) <= 0.001;
  if (wasAt100) {
    return { zoom: nextRawZoom, snappedTo100: false };
  }
  if (Math.abs(nextRawZoom - 1.0) <= ZOOM_SOFT_DETENT_THRESHOLD) {
    return { zoom: 1.0, snappedTo100: true };
  }
  const crossedUp = prevRawZoom >= 0.82 && prevRawZoom < 1.0 && nextRawZoom > 1.0 && nextRawZoom <= 1.22;
  const crossedDown = prevRawZoom <= 1.22 && prevRawZoom > 1.0 && nextRawZoom < 1.0 && nextRawZoom >= 0.82;
  if (crossedUp || crossedDown) {
    return { zoom: 1.0, snappedTo100: true };
  }
  return { zoom: nextRawZoom, snappedTo100: false };
}

export interface RotationDetentResult {
  angleDeg: number;
  snappedCardinal: number | null;
  newlySnapped: boolean;
  displayCardinalDeg: number | null;
}

/**
 * Applies magnetic cardinal detents at 0° / 90° / 180° / 270° with hysteresis during free rotation,
 * or exact 15° steps when `stepSnapActive` (Alt/Ctrl) is held.
 */
export function applyRotationDetent(
  rawAngleDeg: number,
  prevSnappedCardinal: number | null,
  stepSnapActive: boolean
): RotationDetentResult {
  if (stepSnapActive) {
    return {
      angleDeg: Math.round(rawAngleDeg / 15) * 15,
      snappedCardinal: null,
      newlySnapped: false,
      displayCardinalDeg: null,
    };
  }
  if (
    prevSnappedCardinal !== null &&
    Math.abs(rawAngleDeg - prevSnappedCardinal) <= ROTATION_DETENT_EXIT_DEG
  ) {
    const displayDeg = ((prevSnappedCardinal % 360) + 360) % 360;
    return {
      angleDeg: prevSnappedCardinal,
      snappedCardinal: prevSnappedCardinal,
      newlySnapped: false,
      displayCardinalDeg: displayDeg,
    };
  }
  const nearestCardinal = Math.round(rawAngleDeg / 90) * 90;
  if (Math.abs(rawAngleDeg - nearestCardinal) <= ROTATION_DETENT_ENTER_DEG) {
    const displayDeg = ((nearestCardinal % 360) + 360) % 360;
    return {
      angleDeg: nearestCardinal,
      snappedCardinal: nearestCardinal,
      newlySnapped: prevSnappedCardinal !== nearestCardinal,
      displayCardinalDeg: displayDeg,
    };
  }
  return {
    angleDeg: rawAngleDeg,
    snappedCardinal: null,
    newlySnapped: false,
    displayCardinalDeg: null,
  };
}

export interface TouchContactSample {
  pointerId: number;
  clientX: number;
  clientY: number;
  timestampMs: number;
  width?: number;
  height?: number;
  isPrimary?: boolean;
}

interface TrackedTouchContact {
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  maxMovePx: number;
  downMs: number;
}

export interface MultiTouchRecognizerOptions {
  enablePan?: boolean;
  enablePinch?: boolean;
  enableRotate?: boolean;
  rotationEngageDeg?: number;
  enableThreeFingerSwipe?: boolean;
  quickPinchFit?: boolean;
  palmRejectEnabled?: boolean;
}

export interface MultiTouchMoveOutput {
  transformActive: boolean;
  deltaPanX: number;
  deltaPanY: number;
  scaleFactor: number;
  deltaAngleDeg: number;
  midX: number;
  midY: number;
  threeFingerSwipeActive?: boolean;
  threeFingerDeltaX?: number;
  threeFingerDeltaY?: number;
  threeFingerTotalDx?: number;
  threeFingerTotalDy?: number;
  quickPinchFitTriggered?: boolean;
}

export interface MultiTouchEndOutput {
  tapAction: 'undo' | 'redo' | null;
  tapFingerCount?: 0 | 2 | 3 | 4;
  endedTransform: boolean;
  endedThreeFingerSwipe?: boolean;
  threeFingerSwipeDirection?: 'left' | 'right' | 'up' | 'down' | null;
  gestureActive: boolean;
  tapMidX?: number;
  tapMidY?: number;
}

function normalizeSignedAngleDelta(deg: number): number {
  let d = deg;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

/**
 * Pure state machine for pro studio multi-touch canvas gestures:
 * - Configurable 2-finger pinch-zoom + pan + rotation around midpoint (with configurable twist threshold)
 * - Optional quick pinch-in to fit canvas
 * - Optional 3-finger swipe (e.g. horizontal brush size scrub, focus mode toggle, clear layer)
 * - 2-finger, 3-finger, and 4-finger quick taps with strict movement, duration & palm guards
 */
export class MultiTouchGestureRecognizer {
  private contacts = new Map<number, TrackedTouchContact>();
  private clusterStartMs = 0;
  private peakFingerCount = 0;
  private maxFingerMovePx = 0;
  private palmRejected = false;
  private transformActive = false;
  private rotationUnlocked = false;
  private cumulativeTwistDeg = 0;
  private pairIds: [number, number] | null = null;
  private pairStartMidX = 0;
  private pairStartMidY = 0;
  private pairStartDist = 0;
  private pairStartMs = 0;
  private prevMidX = 0;
  private prevMidY = 0;
  private prevDist = 0;
  private prevAngleDeg = 0;
  private quickPinchFired = false;

  // 3-finger swipe tracking
  private threeStartMidX = 0;
  private threeStartMidY = 0;
  private threePrevMidX = 0;
  private threePrevMidY = 0;
  private threeTotalDx = 0;
  private threeTotalDy = 0;
  private threeSwipeActive = false;
  private lastTapCentroidX = 0;
  private lastTapCentroidY = 0;

  private options: Required<MultiTouchRecognizerOptions> = {
    enablePan: true,
    enablePinch: true,
    enableRotate: true,
    rotationEngageDeg: TOUCH_ROTATION_ENGAGE_DEG,
    enableThreeFingerSwipe: false,
    quickPinchFit: false,
    palmRejectEnabled: true,
  };

  constructor(options?: MultiTouchRecognizerOptions) {
    if (options) {
      this.setOptions(options);
    }
  }

  public setOptions(options: MultiTouchRecognizerOptions): void {
    this.options = {
      enablePan: options.enablePan ?? this.options.enablePan,
      enablePinch: options.enablePinch ?? this.options.enablePinch,
      enableRotate: options.enableRotate ?? this.options.enableRotate,
      rotationEngageDeg:
        typeof options.rotationEngageDeg === 'number' && Number.isFinite(options.rotationEngageDeg)
          ? Math.max(0, Math.min(30, options.rotationEngageDeg))
          : this.options.rotationEngageDeg,
      enableThreeFingerSwipe: options.enableThreeFingerSwipe ?? this.options.enableThreeFingerSwipe,
      quickPinchFit: options.quickPinchFit ?? this.options.quickPinchFit,
      palmRejectEnabled: options.palmRejectEnabled ?? this.options.palmRejectEnabled,
    };
  }

  public reset(): void {
    this.contacts.clear();
    this.clusterStartMs = 0;
    this.peakFingerCount = 0;
    this.maxFingerMovePx = 0;
    this.palmRejected = false;
    this.transformActive = false;
    this.rotationUnlocked = false;
    this.cumulativeTwistDeg = 0;
    this.pairIds = null;
    this.pairStartMs = 0;
    this.quickPinchFired = false;
    this.threeSwipeActive = false;
    this.threeTotalDx = 0;
    this.threeTotalDy = 0;
  }

  public getActiveTouchCount(): number {
    return this.contacts.size;
  }

  public isGestureActive(): boolean {
    return this.transformActive || this.threeSwipeActive || this.contacts.size >= 2;
  }

  private initPairState(timestampMs: number): void {
    if (this.contacts.size !== 2) {
      this.pairIds = null;
      return;
    }
    const iter = Array.from(this.contacts.values());
    const a = iter[0];
    const b = iter[1];
    this.pairIds = [a.pointerId, b.pointerId];
    const midX = (a.x + b.x) * 0.5;
    const midY = (a.y + b.y) * 0.5;
    const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
    const angleDeg = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
    this.pairStartMidX = midX;
    this.pairStartMidY = midY;
    this.pairStartDist = dist;
    this.pairStartMs = timestampMs;
    this.prevMidX = midX;
    this.prevMidY = midY;
    this.prevDist = dist;
    this.prevAngleDeg = angleDeg;
    this.rotationUnlocked = this.options.rotationEngageDeg <= 0;
    this.cumulativeTwistDeg = 0;
    this.quickPinchFired = false;
  }

  private initThreeFingerState(): void {
    if (this.contacts.size !== 3) return;
    let sx = 0;
    let sy = 0;
    for (const c of this.contacts.values()) {
      sx += c.x;
      sy += c.y;
    }
    const cx = sx / 3;
    const cy = sy / 3;
    this.threeStartMidX = cx;
    this.threeStartMidY = cy;
    this.threePrevMidX = cx;
    this.threePrevMidY = cy;
    this.threeTotalDx = 0;
    this.threeTotalDy = 0;
    this.threeSwipeActive = false;
  }

  private updateTapCentroid(): void {
    if (this.contacts.size === 0) return;
    let sx = 0;
    let sy = 0;
    for (const c of this.contacts.values()) {
      sx += c.x;
      sy += c.y;
    }
    this.lastTapCentroidX = sx / this.contacts.size;
    this.lastTapCentroidY = sy / this.contacts.size;
  }

  public onPointerDown(sample: TouchContactSample): { gestureActive: boolean } {
    // Per W3C Pointer Events, `isPrimary === true` on a touch `pointerdown` always starts a new
    // contact cluster; reset any orphaned contacts whose pointerup/pointercancel was dropped by OS.
    if (sample.isPrimary && this.contacts.size > 0 && !this.contacts.has(sample.pointerId)) {
      this.reset();
    }
    if (this.contacts.size === 0) {
      this.clusterStartMs = sample.timestampMs;
      this.peakFingerCount = 0;
      this.maxFingerMovePx = 0;
      this.palmRejected = false;
      this.transformActive = false;
      this.threeSwipeActive = false;
      this.quickPinchFired = false;
    }
    if (
      this.options.palmRejectEnabled &&
      ((typeof sample.width === 'number' && sample.width > TOUCH_PALM_MAX_CONTACT_PX) ||
        (typeof sample.height === 'number' && sample.height > TOUCH_PALM_MAX_CONTACT_PX))
    ) {
      this.palmRejected = true;
    }
    this.contacts.set(sample.pointerId, {
      pointerId: sample.pointerId,
      startX: sample.clientX,
      startY: sample.clientY,
      x: sample.clientX,
      y: sample.clientY,
      maxMovePx: 0,
      downMs: sample.timestampMs,
    });
    if (this.contacts.size > this.peakFingerCount) {
      this.peakFingerCount = this.contacts.size;
    }
    this.updateTapCentroid();
    if (this.contacts.size === 2) {
      this.initPairState(sample.timestampMs);
    } else {
      this.pairIds = null;
      if (this.contacts.size === 3) {
        this.initThreeFingerState();
      }
    }
    return { gestureActive: this.isGestureActive() };
  }

  public onPointerMove(sample: TouchContactSample): MultiTouchMoveOutput {
    const contact = this.contacts.get(sample.pointerId);
    if (!contact) {
      return {
        transformActive: false,
        deltaPanX: 0,
        deltaPanY: 0,
        scaleFactor: 1,
        deltaAngleDeg: 0,
        midX: 0,
        midY: 0,
      };
    }
    if (
      this.options.palmRejectEnabled &&
      ((typeof sample.width === 'number' && sample.width > TOUCH_PALM_MAX_CONTACT_PX) ||
        (typeof sample.height === 'number' && sample.height > TOUCH_PALM_MAX_CONTACT_PX))
    ) {
      this.palmRejected = true;
    }
    contact.x = sample.clientX;
    contact.y = sample.clientY;
    const travel = Math.hypot(contact.x - contact.startX, contact.y - contact.startY);
    if (travel > contact.maxMovePx) contact.maxMovePx = travel;
    if (travel > this.maxFingerMovePx) this.maxFingerMovePx = travel;

    // 3-finger swipe tracking when enabled
    if (this.contacts.size === 3 && this.options.enableThreeFingerSwipe && !this.transformActive) {
      let sx = 0;
      let sy = 0;
      for (const c of this.contacts.values()) {
        sx += c.x;
        sy += c.y;
      }
      const midX = sx / 3;
      const midY = sy / 3;
      const totalDx = midX - this.threeStartMidX;
      const totalDy = midY - this.threeStartMidY;
      const stepDx = midX - this.threePrevMidX;
      const stepDy = midY - this.threePrevMidY;
      this.threePrevMidX = midX;
      this.threePrevMidY = midY;
      this.threeTotalDx = totalDx;
      this.threeTotalDy = totalDy;

      if (
        !this.threeSwipeActive &&
        Math.hypot(totalDx, totalDy) >= TOUCH_THREE_FINGER_SWIPE_ENGAGE_PX
      ) {
        this.threeSwipeActive = true;
      }
      if (this.threeSwipeActive) {
        return {
          transformActive: false,
          deltaPanX: 0,
          deltaPanY: 0,
          scaleFactor: 1,
          deltaAngleDeg: 0,
          midX,
          midY,
          threeFingerSwipeActive: true,
          threeFingerDeltaX: stepDx,
          threeFingerDeltaY: stepDy,
          threeFingerTotalDx: totalDx,
          threeFingerTotalDy: totalDy,
        };
      }
    }

    if (this.contacts.size !== 2 || !this.pairIds) {
      return {
        transformActive: false,
        deltaPanX: 0,
        deltaPanY: 0,
        scaleFactor: 1,
        deltaAngleDeg: 0,
        midX: 0,
        midY: 0,
      };
    }

    const anyTwoFingerEnabled =
      this.options.enablePan || this.options.enablePinch || this.options.enableRotate;
    if (!anyTwoFingerEnabled) {
      return {
        transformActive: false,
        deltaPanX: 0,
        deltaPanY: 0,
        scaleFactor: 1,
        deltaAngleDeg: 0,
        midX: 0,
        midY: 0,
      };
    }

    const a = this.contacts.get(this.pairIds[0]);
    const b = this.contacts.get(this.pairIds[1]);
    if (!a || !b) {
      return {
        transformActive: false,
        deltaPanX: 0,
        deltaPanY: 0,
        scaleFactor: 1,
        deltaAngleDeg: 0,
        midX: 0,
        midY: 0,
      };
    }

    const midX = (a.x + b.x) * 0.5;
    const midY = (a.y + b.y) * 0.5;
    const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
    const angleDeg = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
    const stepAngleDeg = normalizeSignedAngleDelta(angleDeg - this.prevAngleDeg);
    const rotThreshold = this.options.rotationEngageDeg;

    let justActivated = false;
    if (!this.transformActive) {
      const panFromStart = Math.hypot(midX - this.pairStartMidX, midY - this.pairStartMidY);
      const scaleChange = Math.abs(dist / Math.max(1, this.pairStartDist) - 1);
      this.cumulativeTwistDeg += stepAngleDeg;
      const panEngaged = this.options.enablePan && panFromStart >= TOUCH_TRANSFORM_MIN_PAN_PX;
      const pinchEngaged = this.options.enablePinch && scaleChange >= TOUCH_TRANSFORM_MIN_SCALE_DELTA;
      const rotateEngaged =
        this.options.enableRotate &&
        Math.abs(this.cumulativeTwistDeg) >= Math.max(rotThreshold, 2);
      if (panEngaged || pinchEngaged || rotateEngaged) {
        this.transformActive = true;
        justActivated = true;
        if (this.options.enableRotate && Math.abs(this.cumulativeTwistDeg) >= rotThreshold) {
          this.rotationUnlocked = true;
        }
      } else {
        this.prevMidX = midX;
        this.prevMidY = midY;
        this.prevDist = dist;
        this.prevAngleDeg = angleDeg;
        return {
          transformActive: false,
          deltaPanX: 0,
          deltaPanY: 0,
          scaleFactor: 1,
          deltaAngleDeg: 0,
          midX,
          midY,
        };
      }
    }

    // Once quick pinch-in to Fit-to-Screen has fired during this gesture, hold the fitted camera
    // steady until the user lifts their fingers so deceleration frames do not immediately undo it.
    if (this.quickPinchFired) {
      this.prevMidX = midX;
      this.prevMidY = midY;
      this.prevDist = dist;
      this.prevAngleDeg = angleDeg;
      return {
        transformActive: true,
        deltaPanX: 0,
        deltaPanY: 0,
        scaleFactor: 1,
        deltaAngleDeg: 0,
        midX,
        midY,
        quickPinchFitTriggered: false,
      };
    }

    // Optional quick pinch-in snap to Fit-to-Screen
    let quickPinchFitTriggered = false;
    if (
      this.options.quickPinchFit &&
      this.options.enablePinch &&
      !this.quickPinchFired &&
      this.pairStartDist >= 60 &&
      sample.timestampMs - this.pairStartMs <= TOUCH_QUICK_PINCH_MAX_DURATION_MS &&
      dist / this.pairStartDist <= TOUCH_QUICK_PINCH_FIT_RATIO
    ) {
      this.quickPinchFired = true;
      quickPinchFitTriggered = true;
    }

    const deltaPanX = this.options.enablePan ? midX - this.prevMidX : 0;
    const deltaPanY = this.options.enablePan ? midY - this.prevMidY : 0;
    const scaleFactor = this.options.enablePinch ? dist / Math.max(1, this.prevDist) : 1;

    let emitAngleDeg = 0;
    if (this.options.enableRotate) {
      if (this.rotationUnlocked) {
        emitAngleDeg = stepAngleDeg;
      } else if (!justActivated) {
        this.cumulativeTwistDeg += stepAngleDeg;
        if (Math.abs(this.cumulativeTwistDeg) >= rotThreshold) {
          this.rotationUnlocked = true;
          emitAngleDeg = stepAngleDeg;
        }
      }
    }

    this.prevMidX = midX;
    this.prevMidY = midY;
    this.prevDist = dist;
    this.prevAngleDeg = angleDeg;

    return {
      transformActive: true,
      deltaPanX,
      deltaPanY,
      scaleFactor,
      deltaAngleDeg: emitAngleDeg,
      midX,
      midY,
      quickPinchFitTriggered,
    };
  }

  public onPointerUp(pointerId: number, timestampMs: number): MultiTouchEndOutput {
    const existed = this.contacts.delete(pointerId);
    if (!existed) {
      return {
        tapAction: null,
        tapFingerCount: 0,
        endedTransform: false,
        endedThreeFingerSwipe: false,
        threeFingerSwipeDirection: null,
        gestureActive: this.isGestureActive(),
      };
    }
    const wasTransforming = this.transformActive;
    const wasThreeSwiping = this.threeSwipeActive;
    const threeDx = this.threeTotalDx;
    const threeDy = this.threeTotalDy;
    const tapX = this.lastTapCentroidX;
    const tapY = this.lastTapCentroidY;

    if (this.contacts.size === 2 && !wasThreeSwiping) {
      this.initPairState(timestampMs);
      return {
        tapAction: null,
        tapFingerCount: 0,
        endedTransform: false,
        endedThreeFingerSwipe: false,
        threeFingerSwipeDirection: null,
        gestureActive: true,
      };
    }
    this.pairIds = null;

    if (this.contacts.size === 0) {
      const durationMs = Math.max(0, timestampMs - this.clusterStartMs);
      let tapAction: 'undo' | 'redo' | null = null;
      let tapFingerCount: 0 | 2 | 3 | 4 = 0;
      if (
        !wasTransforming &&
        !wasThreeSwiping &&
        !this.palmRejected &&
        durationMs <= TOUCH_TAP_MAX_DURATION_MS &&
        this.maxFingerMovePx <= TOUCH_TAP_MAX_MOVE_PX
      ) {
        if (this.peakFingerCount === 2) {
          tapAction = 'undo';
          tapFingerCount = 2;
        } else if (this.peakFingerCount === 3) {
          tapAction = 'redo';
          tapFingerCount = 3;
        } else if (this.peakFingerCount === 4) {
          tapFingerCount = 4;
        }
      }

      let threeDir: 'left' | 'right' | 'up' | 'down' | null = null;
      if (wasThreeSwiping) {
        if (Math.abs(threeDx) >= Math.abs(threeDy)) {
          threeDir = threeDx >= 0 ? 'right' : 'left';
        } else {
          threeDir = threeDy >= 0 ? 'down' : 'up';
        }
      }

      this.reset();
      return {
        tapAction,
        tapFingerCount,
        endedTransform: wasTransforming,
        endedThreeFingerSwipe: wasThreeSwiping,
        threeFingerSwipeDirection: threeDir,
        gestureActive: false,
        tapMidX: tapX,
        tapMidY: tapY,
      };
    }

    return {
      tapAction: null,
      tapFingerCount: 0,
      endedTransform: false,
      endedThreeFingerSwipe: false,
      threeFingerSwipeDirection: null,
      gestureActive: this.isGestureActive(),
    };
  }

  public onPointerCancel(pointerId: number): MultiTouchEndOutput {
    this.contacts.delete(pointerId);
    const wasTransforming = this.transformActive;
    const wasThreeSwiping = this.threeSwipeActive;
    this.palmRejected = true;
    if (this.contacts.size === 0) {
      this.reset();
      return {
        tapAction: null,
        tapFingerCount: 0,
        endedTransform: wasTransforming,
        endedThreeFingerSwipe: wasThreeSwiping,
        threeFingerSwipeDirection: null,
        gestureActive: false,
      };
    }
    this.pairIds = null;
    return {
      tapAction: null,
      tapFingerCount: 0,
      endedTransform: false,
      endedThreeFingerSwipe: false,
      threeFingerSwipeDirection: null,
      gestureActive: this.isGestureActive(),
    };
  }
}

let activeCanvasMultiTouchCount = 0;

/** Returns `true` while a multi-touch navigation gesture (2+ fingers) is active on the canvas. */
export function isCanvasMultiTouchActive(): boolean {
  return activeCanvasMultiTouchCount >= 2;
}

/**
 * Matches Space across physical keyboards, IME layouts, and tablet driver synthetic SendInput
 * events (e.g. XP-Pen / Wacom express keys emitting VK_SPACE with empty `code`).
 */
export function isSpaceKeyEvent(e: KeyboardEvent): boolean {
  return e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar' || e.keyCode === 32;
}

/**
 * Computes a continuous, branch-cut-free signed angular delta (degrees) between two
 * pointer positions around a pivot, with smooth radial damping near the pivot center
 * to eliminate atan2 singularity jumps.
 */
export function computeSmoothRotationDelta(
  prevX: number,
  prevY: number,
  curX: number,
  curY: number,
  centerX: number,
  centerY: number
): number {
  const v1x = prevX - centerX;
  const v1y = prevY - centerY;
  const v2x = curX - centerX;
  const v2y = curY - centerY;

  const r1 = Math.hypot(v1x, v1y);
  const r2 = Math.hypot(v2x, v2y);
  if (r1 < 1e-4 || r2 < 1e-4) return 0;

  const cross = v1x * v2y - v1y * v2x;
  const dot = v1x * v2x + v1y * v2y;
  const rawDeg = Math.atan2(cross, dot) * (180 / Math.PI);

  const minR = Math.min(r1, r2);
  if (minR >= ROTATION_CENTER_DAMP_RADIUS) {
    return rawDeg;
  }
  const t = Math.max(0, Math.min(1, minR / ROTATION_CENTER_DAMP_RADIUS));
  const smoothGain = t * t * (3 - 2 * t);
  return rawDeg * smoothGain;
}

export function formatZoomPercent(zoom: number): string {
  const safeZoom = Number.isFinite(zoom) ? zoom : 1.0;
  const percent = safeZoom * 100;
  if (percent >= 10000) {
    // Extreme-zoom HUD: keep the readout compact (25600% → "25.6k%").
    const k = Math.round(percent / 100) / 10;
    return `${k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)}k%`;
  }
  if (percent >= 100) {
    return `${Math.round(percent)}%`;
  }
  const rounded = Math.round(percent * 10) / 10;
  return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

export const VIEWPORT_FIT_PADDING = 48;
/** Minimum visible strip (in viewport CSS pixels) of the artboard kept reachable inside the viewport. */
export const MIN_VISIBLE_CANVAS_MARGIN_PX = 64;

/**
 * Clamps `(pan.x, pan.y)` in viewport CSS pixels so at least a generous visible margin
 * of the rotated, zoomed artboard remains reachable inside `[0..viewportW, 0..viewportH]`,
 * and recovers non-finite (`NaN`/`Infinity`) pan values cleanly to the viewport center.
 * Matches `clamp_pan_to_viewport` in `crates/ink-engine/src/camera.rs`.
 */
export function clampPanToViewport(
  pan: { x: number; y: number },
  zoom: number,
  rotationDeg: number,
  dimensions: CanvasDimensions | undefined,
  viewportW: number,
  viewportH: number
): { x: number; y: number } {
  const hasViewport =
    Number.isFinite(viewportW) &&
    Number.isFinite(viewportH) &&
    viewportW > 0 &&
    viewportH > 0;
  const fallbackX = hasViewport ? viewportW * 0.5 : 0;
  const fallbackY = hasViewport ? viewportH * 0.5 : 0;

  const safeX = Number.isFinite(pan?.x) ? pan.x : fallbackX;
  const safeY = Number.isFinite(pan?.y) ? pan.y : fallbackY;

  if (
    !hasViewport ||
    !dimensions ||
    !Number.isFinite(dimensions.width) ||
    !Number.isFinite(dimensions.height) ||
    dimensions.width <= 0 ||
    dimensions.height <= 0
  ) {
    return { x: safeX, y: safeY };
  }

  const safeZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number.isFinite(zoom) ? zoom : 1.0));
  const safeRot = Number.isFinite(rotationDeg) ? rotationDeg : 0;
  const rad = (safeRot * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));

  const halfW = (dimensions.width * absCos + dimensions.height * absSin) * 0.5 * safeZoom;
  const halfH = (dimensions.width * absSin + dimensions.height * absCos) * 0.5 * safeZoom;

  const minVisX = Math.min(MIN_VISIBLE_CANVAS_MARGIN_PX, halfW * 2, viewportW * 0.5);
  const minVisY = Math.min(MIN_VISIBLE_CANVAS_MARGIN_PX, halfH * 2, viewportH * 0.5);

  const minPanX = minVisX - halfW;
  const maxPanX = viewportW - minVisX + halfW;
  const minPanY = minVisY - halfH;
  const maxPanY = viewportH - minVisY + halfH;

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
 * Returns `true` when the artboard bounding box is completely outside (or barely grazing < 4px)
 * the visible viewport `[0..viewportW, 0..viewportH]`, or when camera transforms are non-finite.
 */
export function isCanvasOffscreen(
  pan: { x: number; y: number },
  zoom: number,
  rotationDeg: number,
  dimensions: CanvasDimensions | undefined,
  viewportW: number,
  viewportH: number
): boolean {
  if (
    !Number.isFinite(viewportW) ||
    !Number.isFinite(viewportH) ||
    viewportW <= 0 ||
    viewportH <= 0 ||
    !dimensions ||
    !Number.isFinite(dimensions.width) ||
    !Number.isFinite(dimensions.height) ||
    dimensions.width <= 0 ||
    dimensions.height <= 0
  ) {
    return false;
  }
  if (
    !Number.isFinite(pan?.x) ||
    !Number.isFinite(pan?.y) ||
    !Number.isFinite(zoom) ||
    zoom <= 0 ||
    !Number.isFinite(rotationDeg)
  ) {
    return true;
  }
  const rad = (rotationDeg * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));
  const halfW = (dimensions.width * absCos + dimensions.height * absSin) * 0.5 * zoom;
  const halfH = (dimensions.width * absSin + dimensions.height * absCos) * 0.5 * zoom;

  const overlapX = Math.min(pan.x + halfW, viewportW) - Math.max(pan.x - halfW, 0);
  const overlapY = Math.min(pan.y + halfH, viewportH) - Math.max(pan.y - halfH, 0);
  const minThreshold = Math.min(4, halfW * 2, halfH * 2);
  return overlapX < minThreshold || overlapY < minThreshold;
}

/**
 * Calculates adaptive zoom based on layer/canvas dimensions and viewport size.
 */
export function calculateAdaptiveZoom(
  dimensions: CanvasDimensions | undefined,
  viewport: HTMLDivElement | null
): number {
  if (
    !dimensions ||
    typeof dimensions.width !== 'number' ||
    typeof dimensions.height !== 'number' ||
    !Number.isFinite(dimensions.width) ||
    !Number.isFinite(dimensions.height) ||
    dimensions.height <= 0 ||
    dimensions.width <= 0
  ) {
    return 1.0;
  }

  let vw = viewport?.clientWidth ?? 0;
  let vh = viewport?.clientHeight ?? 0;

  if (vw <= 0 || vh <= 0) {
    if (typeof window !== 'undefined') {
      vw = Math.max(300, window.innerWidth - 300);
      vh = Math.max(300, window.innerHeight - 80);
    } else {
      return 1.0;
    }
  }

  const availH = Math.max(20, vh - VIEWPORT_FIT_PADDING);
  const availW = Math.max(20, vw - VIEWPORT_FIT_PADDING);

  const scaleY = availH / dimensions.height;
  const scaleX = availW / dimensions.width;
  const fitZoom = Math.min(scaleY, scaleX);

  const targetZoom = fitZoom < 1.0 ? fitZoom : 1.0;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, targetZoom));
}

interface UseCanvasNavigationProps {
  dimensions?: CanvasDimensions;
  activeDocumentId?: string | null;
  appView?: 'home' | 'workspace';
  onUndo?: () => void;
  onRedo?: () => void;
  /**
   * Continuous Scroll — shared World-space clamp state. When `.current` is
   * set (notebook + Continuous Scroll enabled), clampPan validates against
   * the multi-page World bounds instead of the single artboard. AppShell's
   * useNotebookContinuousScroll writes it; single-page mode leaves it null
   * (zero overhead, identical clamping behavior).
   */
  worldClampRef?: React.MutableRefObject<NotebookWorldClamp | null>;
}

export function useCanvasNavigation({
  dimensions,
  activeDocumentId = null,
  appView = 'workspace',
  onUndo,
  onRedo,
  worldClampRef,
}: UseCanvasNavigationProps = {}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const onUndoRef = useRef(onUndo);
  onUndoRef.current = onUndo;
  const onRedoRef = useRef(onRedo);
  onRedoRef.current = onRedo;

  const [zoom, setZoomState] = useState<number>(1.0);
  const [pan, setPanState] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [rotation, setRotationState] = useState<number>(0.0);
  const [flipX, setFlipXState] = useState<boolean>(false);
  const [flipY, setFlipYState] = useState<boolean>(false);

  const dimensionsRef = useRef<CanvasDimensions | undefined>(dimensions);
  dimensionsRef.current = dimensions;

  const [isSpaceDown, setIsSpaceDown] = useState<boolean>(false);
  const [isShiftDown, setIsShiftDown] = useState<boolean>(false);
  const [isCtrlDown, setIsCtrlDown] = useState<boolean>(false);
  const [isAltDown, setIsAltDown] = useState<boolean>(false);
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [isRotating, setIsRotating] = useState<boolean>(false);
  const [isZoomDragging, setIsZoomDragging] = useState<boolean>(false);

  // Synchronous refs for sub-frame precision (authoritative source of truth during active interaction)
  const zoomRef = useRef<number>(1.0);
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const rotationRef = useRef<number>(0.0);
  const flipXRef = useRef<boolean>(false);
  const flipYRef = useRef<boolean>(false);

  const isSpaceDownRef = useRef<boolean>(false);
  const isShiftDownRef = useRef<boolean>(false);
  const isCtrlDownRef = useRef<boolean>(false);
  const isAltDownRef = useRef<boolean>(false);
  const isPanningRef = useRef<boolean>(false);
  const isRotatingRef = useRef<boolean>(false);
  const isZoomDraggingRef = useRef<boolean>(false);

  const cameraSubscribersRef = useRef<Set<CameraSubscriber>>(new Set());
  const cameraBroadcastRafRef = useRef<number | null>(null);
  const pendingCameraSourceRef = useRef<CameraChangeSource>('user');
  const navCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);

  // Smooth exponential wheel-zoom interpolation state (#5.17)
  const wheelZoomAnimRef = useRef<{
    rafId: number | null;
    active: boolean;
    targetZoom: number;
    rawZoomTarget: number;
    anchorX: number;
    anchorY: number;
    lastTs: number;
  }>({
    rafId: null,
    active: false,
    targetZoom: 1.0,
    rawZoomTarget: 1.0,
    anchorX: 0,
    anchorY: 0,
    lastTs: 0,
  });

  const cancelSmoothWheelZoom = useCallback(() => {
    const anim = wheelZoomAnimRef.current;
    if (anim.rafId !== null) {
      cancelAnimationFrame(anim.rafId);
      anim.rafId = null;
    }
    anim.active = false;
  }, []);

  const setNavBodyCursor = useCallback((cursor: string | null) => {
    if (typeof document === 'undefined') return;
    document.body.style.cursor = cursor ?? '';
    document.body.style.userSelect = cursor ? 'none' : '';
  }, []);

  const getCameraState = useCallback((): CameraTransformState => {
    return {
      pan: { x: panRef.current.x, y: panRef.current.y },
      zoom: zoomRef.current,
      rotation: rotationRef.current,
      flipX: flipXRef.current,
      flipY: flipYRef.current,
    };
  }, []);

  const subscribeCamera = useCallback((listener: CameraSubscriber) => {
    cameraSubscribersRef.current.add(listener);
    return () => {
      cameraSubscribersRef.current.delete(listener);
    };
  }, []);

  const emitCameraToSubscribers = useCallback(
    (source: CameraChangeSource = 'user') => {
      const camera = getCameraState();
      const meta: CameraChangeMeta = { source };
      cameraSubscribersRef.current.forEach((listener) => {
        listener(camera, meta);
      });
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent<CameraTransformState>(CAMERA_CHANGE_EVENT, { detail: camera })
        );
      }
    },
    [getCameraState]
  );

  // Direct rAF-coalesced camera broadcast to CanvasArea DOM & ViewportCompositor (ZERO React setState calls)
  const scheduleCameraBroadcast = useCallback(
    (source: CameraChangeSource = 'user') => {
      // Preserve higher-priority intent if multiple updates coalesce into the same frame:
      // 'user' > 'resize' > 'programmatic' > 'native'
      if (cameraBroadcastRafRef.current === null) {
        pendingCameraSourceRef.current = source;
      } else if (source === 'user') {
        pendingCameraSourceRef.current = 'user';
      } else if (
        source === 'resize' &&
        (pendingCameraSourceRef.current === 'programmatic' ||
          pendingCameraSourceRef.current === 'native')
      ) {
        pendingCameraSourceRef.current = 'resize';
      } else if (
        source === 'programmatic' &&
        pendingCameraSourceRef.current === 'native'
      ) {
        pendingCameraSourceRef.current = 'programmatic';
      }
      if (cameraBroadcastRafRef.current !== null) return;
      cameraBroadcastRafRef.current = requestAnimationFrame(() => {
        cameraBroadcastRafRef.current = null;
        const emitSource = pendingCameraSourceRef.current;
        pendingCameraSourceRef.current = 'user';
        emitCameraToSubscribers(emitSource);
      });
    },
    [emitCameraToSubscribers]
  );

  const broadcastCameraImmediate = useCallback(
    (source: CameraChangeSource = 'user') => {
      if (cameraBroadcastRafRef.current !== null) {
        cancelAnimationFrame(cameraBroadcastRafRef.current);
        cameraBroadcastRafRef.current = null;
      }
      pendingCameraSourceRef.current = 'user';
      emitCameraToSubscribers(source);
    },
    [emitCameraToSubscribers]
  );

  const commitNavStateImmediate = useCallback(() => {
    if (navCommitTimerRef.current !== null) {
      clearTimeout(navCommitTimerRef.current);
      navCommitTimerRef.current = null;
    }
    setZoomState(zoomRef.current);
    setPanState({ x: panRef.current.x, y: panRef.current.y });
    setRotationState(rotationRef.current);
    setFlipXState(flipXRef.current);
    setFlipYState(flipYRef.current);
  }, []);

  // Debounced commit to React state (~140ms after wheel/inertia ends; never per-rAF during motion)
  const scheduleNavStateCommit = useCallback(() => {
    if (navCommitTimerRef.current !== null) {
      clearTimeout(navCommitTimerRef.current);
    }
    navCommitTimerRef.current = setTimeout(() => {
      navCommitTimerRef.current = null;
      if (isPanningRef.current || isRotatingRef.current || isZoomDraggingRef.current) return;
      commitNavStateImmediate();
    }, NAV_STATE_COMMIT_DEBOUNCE_MS);
  }, [commitNavStateImmediate]);

  useEffect(() => {
    const unsubDrawing = recoveryService.subscribeDrawingActive((active) => {
      if (active) {
        cancelSmoothWheelZoom();
      }
    });
    return () => {
      unsubDrawing();
      cancelSmoothWheelZoom();
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
      if (cameraBroadcastRafRef.current !== null) {
        cancelAnimationFrame(cameraBroadcastRafRef.current);
        cameraBroadcastRafRef.current = null;
      }
      if (navCommitTimerRef.current !== null) {
        clearTimeout(navCommitTimerRef.current);
        navCommitTimerRef.current = null;
      }
    };
  }, [cancelSmoothWheelZoom]);

  const panStartRef = useRef<{ clientX: number; clientY: number; panX: number; panY: number }>({
    clientX: 0,
    clientY: 0,
    panX: 0,
    panY: 0,
  });

  const rotateStartRef = useRef<{
    lastX: number;
    lastY: number;
    startCanvasRotation: number;
    totalAngleDelta: number;
    targetRotation: number;
    startPan: { x: number; y: number };
    center: { x: number; y: number };
  }>({
    lastX: 0,
    lastY: 0,
    startCanvasRotation: 0,
    totalAngleDelta: 0,
    targetRotation: 0,
    startPan: { x: 0, y: 0 },
    center: { x: 0, y: 0 },
  });

  const zoomDragStartRef = useRef<{
    clientX: number;
    clientY: number;
    anchorX: number;
    anchorY: number;
    startZoom: number;
    startPan: { x: number; y: number };
  }>({
    clientX: 0,
    clientY: 0,
    anchorX: 0,
    anchorY: 0,
    startZoom: 1,
    startPan: { x: 0, y: 0 },
  });

  const hasInitializedCenterRef = useRef<boolean>(false);

  const clampPan = useCallback(
    (
      nextPan: { x: number; y: number },
      targetZoom: number = zoomRef.current,
      targetRotation: number = rotationRef.current
    ): { x: number; y: number } => {
      const vp = viewportRef.current;
      const vw = vp?.clientWidth ?? 0;
      const vh = vp?.clientHeight ?? 0;
      // Continuous Scroll — World-bounds clamping when a notebook layout is
      // active; otherwise the original single-artboard clamp (unchanged).
      const worldClamp = worldClampRef?.current;
      if (worldClamp) {
        return clampPanToWorldClamp(nextPan, targetZoom, targetRotation, worldClamp, vw, vh);
      }
      return clampPanToViewport(
        nextPan,
        targetZoom,
        targetRotation,
        dimensionsRef.current,
        vw,
        vh
      );
    },
    [worldClampRef]
  );

  /**
   * Dynamic zoom floor (Phase 2A): the notebook World clamp's `minZoom` while
   * a Continuous-Scroll layout is active (the focus window never zooms out to
   * 1%), else the global MIN_ZOOM. Reads only the stable clamp ref, so it is
   * safe inside long-lived event handlers without dependency churn.
   */
  const zoomFloor = (): number => worldClampRef?.current?.minZoom ?? MIN_ZOOM;

  const setZoom = useCallback(
    (newZoomOrFn: number | ((prev: number) => number)) => {
      cancelSmoothWheelZoom();
      const next = typeof newZoomOrFn === 'function' ? newZoomOrFn(zoomRef.current) : newZoomOrFn;
      const safe = Number.isFinite(next) ? next : 1.0;
      const clamped = Math.min(MAX_ZOOM, Math.max(zoomFloor(), safe));
      zoomRef.current = clamped;
      setZoomState(clamped);
      broadcastCameraImmediate();
    },
    [broadcastCameraImmediate, cancelSmoothWheelZoom]
  );

  const setPan = useCallback(
    (newPanOrFn: { x: number; y: number } | ((prev: { x: number; y: number }) => { x: number; y: number })) => {
      cancelSmoothWheelZoom();
      const next = typeof newPanOrFn === 'function' ? newPanOrFn(panRef.current) : newPanOrFn;
      panRef.current = clampPan(next);
      setPanState(panRef.current);
      broadcastCameraImmediate();
    },
    [broadcastCameraImmediate, cancelSmoothWheelZoom, clampPan]
  );

  /** Zero-React-rerender live pan update for smooth 60-240Hz Navigator drag. */
  const setPanLive = useCallback(
    (nextPan: { x: number; y: number }, commit = false) => {
      cancelSmoothWheelZoom();
      if (!Number.isFinite(nextPan.x) || !Number.isFinite(nextPan.y)) return;
      panRef.current = clampPan(nextPan);
      if (commit) {
        broadcastCameraImmediate();
        commitNavStateImmediate();
      } else {
        scheduleCameraBroadcast();
      }
    },
    [broadcastCameraImmediate, cancelSmoothWheelZoom, clampPan, commitNavStateImmediate, scheduleCameraBroadcast]
  );

  /**
   * Atomically updates pan/zoom/rotation/flip in a single zero-rerender live pass
   * (used by collaborative Follow Camera for silky 60fps real-time tracking).
   */
  const setCameraLive = useCallback(
    (
      next: Partial<CameraTransformState>,
      commit = false,
      source: CameraChangeSource = 'programmatic'
    ) => {
      cancelSmoothWheelZoom();
      if (typeof next.zoom === 'number' && Number.isFinite(next.zoom)) {
        zoomRef.current = Math.min(MAX_ZOOM, Math.max(zoomFloor(), next.zoom));
      }
      if (typeof next.rotation === 'number' && Number.isFinite(next.rotation)) {
        rotationRef.current = next.rotation;
      }
      if (next.pan && Number.isFinite(next.pan.x) && Number.isFinite(next.pan.y)) {
        panRef.current = clampPan(next.pan, zoomRef.current, rotationRef.current);
      }
      if (typeof next.flipX === 'boolean') {
        flipXRef.current = next.flipX;
      }
      if (typeof next.flipY === 'boolean') {
        flipYRef.current = next.flipY;
      }
      if (commit) {
        broadcastCameraImmediate(source);
        commitNavStateImmediate();
      } else {
        scheduleCameraBroadcast(source);
        // Native Rust gestures emit an explicit `commit: true` on GestureEnd / wheel settle;
        // avoid triggering React tree re-renders mid-drag when the user briefly pauses.
        if (source !== 'native') {
          scheduleNavStateCommit();
        }
      }
    },
    [
      broadcastCameraImmediate,
      cancelSmoothWheelZoom,
      clampPan,
      commitNavStateImmediate,
      scheduleCameraBroadcast,
      scheduleNavStateCommit,
    ]
  );

  const setRotation = useCallback(
    (newRotationOrFn: number | ((prev: number) => number)) => {
      const next = typeof newRotationOrFn === 'function' ? newRotationOrFn(rotationRef.current) : newRotationOrFn;
      const safeRot = Number.isFinite(next) ? next : 0.0;
      rotationRef.current = safeRot;
      setRotationState(safeRot);
      broadcastCameraImmediate();
    },
    [broadcastCameraImmediate]
  );

  /** Rotates canvas around the viewport center by `deltaDeg` degrees. */
  const rotateBy = useCallback(
    (deltaDeg: number) => {
      if (!Number.isFinite(deltaDeg) || Math.abs(deltaDeg) < 0.0001) return;
      const viewport = viewportRef.current;
      const nextRotation = rotationRef.current + deltaDeg;
      if (!viewport || viewport.clientWidth <= 0 || viewport.clientHeight <= 0) {
        rotationRef.current = nextRotation;
        setRotationState(nextRotation);
        broadcastCameraImmediate();
        return;
      }
      const vc = {
        x: viewport.clientWidth / 2,
        y: viewport.clientHeight / 2,
      };
      const dRad = (deltaDeg * Math.PI) / 180;
      const rx = panRef.current.x - vc.x;
      const ry = panRef.current.y - vc.y;
      const clampedPan = clampPan(
        {
          x: vc.x + rx * Math.cos(dRad) - ry * Math.sin(dRad),
          y: vc.y + rx * Math.sin(dRad) + ry * Math.cos(dRad),
        },
        zoomRef.current,
        nextRotation
      );
      rotationRef.current = nextRotation;
      panRef.current = clampedPan;
      setRotationState(nextRotation);
      setPanState(clampedPan);
      broadcastCameraImmediate();
    },
    [broadcastCameraImmediate, clampPan]
  );

  const centerCanvas = useCallback(
    (targetZoom: number = zoomRef.current) => {
      cancelSmoothWheelZoom();
      const viewport = viewportRef.current;
      let vw = viewport?.clientWidth ?? 0;
      let vh = viewport?.clientHeight ?? 0;

      if (vw <= 0 || vh <= 0) {
        if (typeof window !== 'undefined') {
          vw = Math.max(300, window.innerWidth - 300);
          vh = Math.max(300, window.innerHeight - 80);
        } else {
          return;
        }
      }

      const newCenter = {
        x: Math.round(vw / 2),
        y: Math.round(vh / 2),
      };

      const safeZoom = Number.isFinite(targetZoom) ? targetZoom : 1.0;
      const clampedZoom = Math.min(MAX_ZOOM, Math.max(zoomFloor(), safeZoom));
      panRef.current = newCenter;
      zoomRef.current = clampedZoom;
      setPanState(newCenter);
      setZoomState(clampedZoom);
      broadcastCameraImmediate();
    },
    [broadcastCameraImmediate, cancelSmoothWheelZoom]
  );

  /**
   * Reset zoom based on layer/canvas dimensions.
   * Validates customDims so passing a React MouseEvent directly from onClick never produces NaN.
   * Programmatic resets (passing explicit customDims or `{ silent: true }`) suppress the
   * transient "View Fit" action toast so opening/switching documents stays uncluttered.
   */
  const resetZoomAndCenter = useCallback(
    (customDims?: CanvasDimensions, options?: { silent?: boolean }) => {
      cancelSmoothWheelZoom();
      const isValidCustom =
        customDims &&
        typeof (customDims as CanvasDimensions).width === 'number' &&
        typeof (customDims as CanvasDimensions).height === 'number' &&
        Number.isFinite((customDims as CanvasDimensions).width) &&
        Number.isFinite((customDims as CanvasDimensions).height);
      const activeDims = isValidCustom ? customDims : dimensionsRef.current;
      const targetZoom = calculateAdaptiveZoom(activeDims, viewportRef.current);
      rotationRef.current = 0.0;
      setRotationState(0.0);
      hasInitializedCenterRef.current = true;
      centerCanvas(targetZoom);
      const isSilent = options?.silent ?? Boolean(isValidCustom);
      if (!isSilent) {
        dispatchActionToast(t('View Fit ({percent})', { percent: formatZoomPercent(targetZoom) }), 'nav');
      }
    },
    [cancelSmoothWheelZoom, centerCanvas]
  );

  const resetRotation = useCallback(() => {
    cancelSmoothWheelZoom();
    const viewport = viewportRef.current;
    if (!viewport) {
      const hadRot = Math.abs(rotationRef.current) >= 0.0001;
      rotationRef.current = 0.0;
      setRotationState(0.0);
      broadcastCameraImmediate();
      if (hadRot) dispatchActionToast(t('Rotation {deg}°', { deg: 0 }), 'nav');
      return;
    }

    const vc = {
      x: viewport.clientWidth / 2,
      y: viewport.clientHeight / 2,
    };

    const currentRotation = rotationRef.current;
    if (Math.abs(currentRotation) < 0.0001) return;

    const dRad = (-currentRotation * Math.PI) / 180;
    const rx = panRef.current.x - vc.x;
    const ry = panRef.current.y - vc.y;
    const clampedPan = clampPan(
      {
        x: vc.x + rx * Math.cos(dRad) - ry * Math.sin(dRad),
        y: vc.y + rx * Math.sin(dRad) + ry * Math.cos(dRad),
      },
      zoomRef.current,
      0.0
    );

    rotationRef.current = 0.0;
    panRef.current = clampedPan;
    setRotationState(0.0);
    setPanState(clampedPan);
    broadcastCameraImmediate();
    dispatchActionToast(t('Rotation {deg}°', { deg: 0 }), 'nav');
  }, [broadcastCameraImmediate, cancelSmoothWheelZoom, clampPan]);

  /**
   * Non-destructive horizontal view reflection across the viewport vertical midline (CSP-style).
   * Does not modify any layer pixel buffers.
   */
  const toggleFlipHorizontal = useCallback(() => {
    const viewport = viewportRef.current;
    const vw = viewport?.clientWidth ?? 0;
    if (vw > 0) {
      panRef.current = {
        x: vw - panRef.current.x,
        y: panRef.current.y,
      };
    }
    if (Math.abs(rotationRef.current) > 0.0001) {
      rotationRef.current = -rotationRef.current;
    } else {
      rotationRef.current = 0;
    }
    flipXRef.current = !flipXRef.current;
    broadcastCameraImmediate();
    commitNavStateImmediate();
  }, [broadcastCameraImmediate, commitNavStateImmediate]);

  /**
   * Non-destructive vertical view reflection across the viewport horizontal midline (CSP-style).
   * Does not modify any layer pixel buffers.
   */
  const toggleFlipVertical = useCallback(() => {
    const viewport = viewportRef.current;
    const vh = viewport?.clientHeight ?? 0;
    if (vh > 0) {
      panRef.current = {
        x: panRef.current.x,
        y: vh - panRef.current.y,
      };
    }
    if (Math.abs(rotationRef.current) > 0.0001) {
      rotationRef.current = -rotationRef.current;
    } else {
      rotationRef.current = 0;
    }
    flipYRef.current = !flipYRef.current;
    broadcastCameraImmediate();
    commitNavStateImmediate();
  }, [broadcastCameraImmediate, commitNavStateImmediate]);

  /**
   * Clears both horizontal and vertical non-destructive view reflections.
   */
  const resetViewFlip = useCallback(() => {
    const wasFlipX = flipXRef.current;
    const wasFlipY = flipYRef.current;
    if (!wasFlipX && !wasFlipY) return;

    const viewport = viewportRef.current;
    const vw = viewport?.clientWidth ?? 0;
    const vh = viewport?.clientHeight ?? 0;

    let nextPanX = panRef.current.x;
    let nextPanY = panRef.current.y;
    let nextRot = rotationRef.current;

    if (wasFlipX) {
      if (vw > 0) nextPanX = vw - nextPanX;
      nextRot = -nextRot;
    }
    if (wasFlipY) {
      if (vh > 0) nextPanY = vh - nextPanY;
      nextRot = -nextRot;
    }

    panRef.current = { x: nextPanX, y: nextPanY };
    rotationRef.current = Math.abs(nextRot) > 0.0001 ? nextRot : 0;
    flipXRef.current = false;
    flipYRef.current = false;
    broadcastCameraImmediate();
    commitNavStateImmediate();
  }, [broadcastCameraImmediate, commitNavStateImmediate]);

  const zoomToViewportCenter = useCallback(
    (targetZoom: number) => {
      cancelSmoothWheelZoom();
      const viewport = viewportRef.current;
      if (!viewport) return;

      const currentZoom = zoomRef.current;
      const clampedZoom = Math.min(MAX_ZOOM, Math.max(zoomFloor(), targetZoom));
      if (Math.abs(clampedZoom - currentZoom) < 0.0001) return;

      const vw = viewport.clientWidth;
      const vh = viewport.clientHeight;
      const centerX = vw / 2;
      const centerY = vh / 2;

      const ratio = clampedZoom / currentZoom;
      const clampedPan = clampPan(
        {
          x: centerX - (centerX - panRef.current.x) * ratio,
          y: centerY - (centerY - panRef.current.y) * ratio,
        },
        clampedZoom,
        rotationRef.current
      );

      zoomRef.current = clampedZoom;
      panRef.current = clampedPan;

      setZoomState(clampedZoom);
      setPanState(clampedPan);
      broadcastCameraImmediate();
    },
    [broadcastCameraImmediate, cancelSmoothWheelZoom, clampPan]
  );

  /** Zero-React-rerender live zoom around viewport center (for Navigator slider scrubbing). */
  const setZoomLive = useCallback(
    (targetZoom: number, commit = false) => {
      cancelSmoothWheelZoom();
      if (!Number.isFinite(targetZoom)) return;
      const currentZoom = zoomRef.current;
      const clampedZoom = Math.min(MAX_ZOOM, Math.max(zoomFloor(), targetZoom));
      const viewport = viewportRef.current;
      if (viewport && viewport.clientWidth > 0 && viewport.clientHeight > 0 && Math.abs(clampedZoom - currentZoom) >= 0.00001) {
        const centerX = viewport.clientWidth / 2;
        const centerY = viewport.clientHeight / 2;
        const ratio = clampedZoom / currentZoom;
        panRef.current = clampPan(
          {
            x: centerX - (centerX - panRef.current.x) * ratio,
            y: centerY - (centerY - panRef.current.y) * ratio,
          },
          clampedZoom,
          rotationRef.current
        );
      }
      zoomRef.current = clampedZoom;
      if (commit) {
        broadcastCameraImmediate();
        commitNavStateImmediate();
      } else {
        scheduleCameraBroadcast();
      }
    },
    [broadcastCameraImmediate, cancelSmoothWheelZoom, clampPan, commitNavStateImmediate, scheduleCameraBroadcast]
  );

  const zoomIn = useCallback(() => {
    const current = zoomRef.current;
    let target = ZOOM_PRESETS.find((p) => p > current * 1.01);
    if (!target) target = MAX_ZOOM;
    zoomToViewportCenter(target);
  }, [zoomToViewportCenter]);

  const zoomOut = useCallback(() => {
    const current = zoomRef.current;
    let target: number | undefined;
    for (let i = ZOOM_PRESETS.length - 1; i >= 0; i--) {
      if (ZOOM_PRESETS[i] < current * 0.99) {
        target = ZOOM_PRESETS[i];
        break;
      }
    }
    if (!target) target = MIN_ZOOM;
    zoomToViewportCenter(target);
  }, [zoomToViewportCenter]);

  const resetZoomTo100 = useCallback(() => {
    setZoomLive(1.0, true);
    dispatchActionToast(t('Zoom 100%'), 'nav');
  }, [setZoomLive]);

  const startPan = useCallback(
    (e: React.PointerEvent | PointerEvent) => {
      e.preventDefault();
      cancelSmoothWheelZoom();
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;

      const activePointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
      const isTouchDrag = e.pointerType === 'touch';
      const captureTarget =
        ((e as React.PointerEvent).currentTarget as HTMLElement | null) ?? viewportRef.current;
      if (activePointerId !== null) {
        try {
          captureTarget?.setPointerCapture?.(activePointerId);
        } catch {
          // Ignore synthetic pointer capture errors
        }
      }
      isPanningRef.current = true;
      panStartRef.current = {
        clientX: e.clientX,
        clientY: e.clientY,
        panX: panRef.current.x,
        panY: panRef.current.y,
      };

      const teardown = () => {
        window.removeEventListener('pointermove', handleWindowPointerMove);
        window.removeEventListener('pointerup', handleWindowPointerUp, true);
        window.removeEventListener('pointercancel', handleWindowPointerUp, true);
        window.removeEventListener('mouseup', handleWindowMouseUp, true);
        window.removeEventListener('blur', finishPan);
        if (activePointerId !== null) {
          try {
            if (captureTarget?.hasPointerCapture?.(activePointerId)) {
              captureTarget.releasePointerCapture(activePointerId);
            }
          } catch {
            // Ignore synthetic capture release errors
          }
        }
        setNavBodyCursor(null);
        if (activeDragCleanupRef.current === teardown) {
          activeDragCleanupRef.current = null;
        }
      };

      const finishPan = () => {
        teardown();
        if (!isPanningRef.current) return;
        isPanningRef.current = false;
        broadcastCameraImmediate();
        setIsPanning(false);
        commitNavStateImmediate();
      };

      const handleWindowPointerMove = (ev: PointerEvent) => {
        if (!isPanningRef.current) return;
        if (
          activePointerId !== null &&
          typeof ev.pointerId === 'number' &&
          ev.pointerId !== activePointerId
        ) {
          return;
        }
        if (isTouchDrag) {
          if (isCanvasMultiTouchActive()) return;
          if (ev.cancelable) ev.preventDefault();
        }
        // Recover immediately if pen/mouse button lifted without delivering pointerup (XP-Pen / WinTab proximity drop).
        // Skip for touch: touch drivers occasionally report buttons=0 mid-drag and rely on pointerup/pointercancel.
        if (!isTouchDrag && ev.pointerType !== 'touch' && typeof ev.buttons === 'number' && ev.buttons === 0) {
          finishPan();
          return;
        }
        const dx = ev.clientX - panStartRef.current.clientX;
        const dy = ev.clientY - panStartRef.current.clientY;
        panRef.current = clampPan({
          x: panStartRef.current.panX + dx,
          y: panStartRef.current.panY + dy,
        });
        scheduleCameraBroadcast();
      };

      const handleWindowPointerUp = (ev: PointerEvent) => {
        if (
          activePointerId !== null &&
          typeof ev.pointerId === 'number' &&
          ev.pointerId !== activePointerId &&
          (isTouchDrag || typeof ev.buttons !== 'number' || ev.buttons !== 0)
        ) {
          return;
        }
        finishPan();
      };

      const handleWindowMouseUp = (ev: MouseEvent) => {
        if (isTouchDrag) return;
        if (typeof ev.buttons !== 'number' || ev.buttons === 0) {
          finishPan();
        }
      };

      activeDragCleanupRef.current = teardown;
      window.addEventListener('pointermove', handleWindowPointerMove, {
        passive: !isTouchDrag,
      });
      window.addEventListener('pointerup', handleWindowPointerUp, true);
      window.addEventListener('pointercancel', handleWindowPointerUp, true);
      window.addEventListener('mouseup', handleWindowMouseUp, true);
      window.addEventListener('blur', finishPan);
      setNavBodyCursor('grabbing');
      setIsPanning(true);
    },
    [
      broadcastCameraImmediate,
      cancelSmoothWheelZoom,
      clampPan,
      commitNavStateImmediate,
      scheduleCameraBroadcast,
      setNavBodyCursor,
    ]
  );

  const startRotate = useCallback(
    (e: React.PointerEvent | PointerEvent) => {
      e.preventDefault();
      cancelSmoothWheelZoom();
      const viewport = viewportRef.current;
      if (!viewport) return;

      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;

      let cachedRect: DOMRect | null = viewport.getBoundingClientRect();
      const vc = {
        x: viewport.clientWidth / 2,
        y: viewport.clientHeight / 2,
      };

      const px = e.clientX - cachedRect.left;
      const py = e.clientY - cachedRect.top;

      rotateStartRef.current = {
        lastX: px,
        lastY: py,
        startCanvasRotation: rotationRef.current,
        totalAngleDelta: 0,
        targetRotation: rotationRef.current,
        startPan: { ...panRef.current },
        center: vc,
      };

      const activePointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
      const isTouchDrag = e.pointerType === 'touch';
      const captureTarget =
        ((e as React.PointerEvent).currentTarget as HTMLElement | null) ?? viewport;
      if (activePointerId !== null) {
        try {
          captureTarget?.setPointerCapture?.(activePointerId);
        } catch {
          // Ignore synthetic pointer capture errors
        }
      }
      let smoothRafId: number | null = null;
      let lastFrameTs = performance.now();
      let snappedCardinal: number | null =
        Math.abs(rotationRef.current - Math.round(rotationRef.current / 90) * 90) < 0.05
          ? Math.round(rotationRef.current / 90) * 90
          : null;

      const applyRotationToCamera = (angleDeg: number) => {
        const { center, startCanvasRotation, startPan } = rotateStartRef.current;
        rotationRef.current = angleDeg;
        const dRad = ((angleDeg - startCanvasRotation) * Math.PI) / 180;
        const cos = Math.cos(dRad);
        const sin = Math.sin(dRad);
        const rx = startPan.x - center.x;
        const ry = startPan.y - center.y;
        panRef.current = clampPan(
          {
            x: center.x + rx * cos - ry * sin,
            y: center.y + rx * sin + ry * cos,
          },
          zoomRef.current,
          angleDeg
        );
      };

      const stepSmoothRotation = (now: number) => {
        smoothRafId = null;
        if (!isRotatingRef.current) return;

        const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameTs) / 1000));
        lastFrameTs = now;

        const target = rotateStartRef.current.targetRotation;
        const current = rotationRef.current;
        const diff = target - current;

        if (Math.abs(diff) < 0.01) {
          if (current !== target) {
            applyRotationToCamera(target);
            emitCameraToSubscribers();
          }
          return;
        }

        const alpha = 1 - Math.exp(-dt * 28);
        applyRotationToCamera(current + diff * alpha);
        emitCameraToSubscribers();
        smoothRafId = requestAnimationFrame(stepSmoothRotation);
      };

      const ensureSmoothLoop = () => {
        if (smoothRafId === null) {
          lastFrameTs = performance.now();
          smoothRafId = requestAnimationFrame(stepSmoothRotation);
        }
      };

      const teardown = () => {
        if (smoothRafId !== null) {
          cancelAnimationFrame(smoothRafId);
          smoothRafId = null;
        }
        window.removeEventListener('pointermove', handleWindowPointerMove);
        window.removeEventListener('pointerup', handleWindowPointerUp, true);
        window.removeEventListener('pointercancel', handleWindowPointerUp, true);
        window.removeEventListener('mouseup', handleWindowMouseUp, true);
        window.removeEventListener('blur', finishRotate);
        if (activePointerId !== null) {
          try {
            if (captureTarget?.hasPointerCapture?.(activePointerId)) {
              captureTarget.releasePointerCapture(activePointerId);
            }
          } catch {
            // Ignore synthetic capture release errors
          }
        }
        setNavBodyCursor(null);
        if (activeDragCleanupRef.current === teardown) {
          activeDragCleanupRef.current = null;
        }
      };

      const finishRotate = () => {
        teardown();
        if (!isRotatingRef.current) return;
        isRotatingRef.current = false;
        applyRotationToCamera(rotateStartRef.current.targetRotation);
        broadcastCameraImmediate();
        setIsRotating(false);
        commitNavStateImmediate();
      };

      const handleWindowPointerMove = (ev: PointerEvent) => {
        if (!isRotatingRef.current) return;
        if (
          activePointerId !== null &&
          typeof ev.pointerId === 'number' &&
          ev.pointerId !== activePointerId
        ) {
          return;
        }
        if (isTouchDrag) {
          if (isCanvasMultiTouchActive()) return;
          if (ev.cancelable) ev.preventDefault();
        }
        if (!isTouchDrag && ev.pointerType !== 'touch' && typeof ev.buttons === 'number' && ev.buttons === 0) {
          finishRotate();
          return;
        }
        const vp = viewportRef.current;
        if (!vp) return;
        if (!cachedRect) cachedRect = vp.getBoundingClientRect();
        const center = rotateStartRef.current.center;
        const curX = ev.clientX - cachedRect.left;
        const curY = ev.clientY - cachedRect.top;

        const diff = computeSmoothRotationDelta(
          rotateStartRef.current.lastX,
          rotateStartRef.current.lastY,
          curX,
          curY,
          center.x,
          center.y
        );

        rotateStartRef.current.lastX = curX;
        rotateStartRef.current.lastY = curY;
        rotateStartRef.current.totalAngleDelta += diff;

        const rawTarget =
          rotateStartRef.current.startCanvasRotation + rotateStartRef.current.totalAngleDelta;

        const modKeys = useUiStore.getState().appSettings.modifierKeys;
        const altActivatesRotate =
          (isSpaceDownRef.current && modKeys.altSpace === 'rotate') || modKeys.alt === 'rotate';
        const ctrlActivatesRotate =
          (isSpaceDownRef.current && modKeys.ctrlSpace === 'rotate') || modKeys.ctrl === 'rotate';
        const stepSnapActive = Boolean(
          (ev.altKey && !altActivatesRotate) || (ev.ctrlKey && !ctrlActivatesRotate)
        );
        const detent = applyRotationDetent(rawTarget, snappedCardinal, stepSnapActive);
        snappedCardinal = detent.snappedCardinal;
        if (detent.newlySnapped && detent.displayCardinalDeg !== null) {
          dispatchActionToast(t('Rotation {deg}°', { deg: detent.displayCardinalDeg }), 'nav');
        }

        rotateStartRef.current.targetRotation = detent.angleDeg;
        ensureSmoothLoop();
      };

      const handleWindowPointerUp = (ev: PointerEvent) => {
        if (
          activePointerId !== null &&
          typeof ev.pointerId === 'number' &&
          ev.pointerId !== activePointerId &&
          (isTouchDrag || typeof ev.buttons !== 'number' || ev.buttons !== 0)
        ) {
          return;
        }
        finishRotate();
      };

      const handleWindowMouseUp = (ev: MouseEvent) => {
        if (isTouchDrag) return;
        if (typeof ev.buttons !== 'number' || ev.buttons === 0) {
          finishRotate();
        }
      };

      isRotatingRef.current = true;
      activeDragCleanupRef.current = teardown;
      window.addEventListener('pointermove', handleWindowPointerMove, {
        passive: !isTouchDrag,
      });
      window.addEventListener('pointerup', handleWindowPointerUp, true);
      window.addEventListener('pointercancel', handleWindowPointerUp, true);
      window.addEventListener('mouseup', handleWindowMouseUp, true);
      window.addEventListener('blur', finishRotate);
      setNavBodyCursor(ROTATE_CURSOR_CSS);
      setIsRotating(true);
    },
    [
      broadcastCameraImmediate,
      cancelSmoothWheelZoom,
      clampPan,
      commitNavStateImmediate,
      emitCameraToSubscribers,
      setNavBodyCursor,
    ]
  );

  const startZoomDrag = useCallback(
    (e: React.PointerEvent | PointerEvent) => {
      e.preventDefault();
      cancelSmoothWheelZoom();
      const viewport = viewportRef.current;
      if (!viewport) return;

      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;

      const rect = viewport.getBoundingClientRect();
      zoomDragStartRef.current = {
        clientX: e.clientX,
        clientY: e.clientY,
        anchorX: e.clientX - rect.left,
        anchorY: e.clientY - rect.top,
        startZoom: zoomRef.current,
        startPan: { ...panRef.current },
      };

      const activePointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
      const isTouchDrag = e.pointerType === 'touch';
      const captureTarget =
        ((e as React.PointerEvent).currentTarget as HTMLElement | null) ?? viewport;
      if (activePointerId !== null) {
        try {
          captureTarget?.setPointerCapture?.(activePointerId);
        } catch {
          // Ignore synthetic pointer capture errors
        }
      }

      const teardown = () => {
        window.removeEventListener('pointermove', handleWindowPointerMove);
        window.removeEventListener('pointerup', handleWindowPointerUp, true);
        window.removeEventListener('pointercancel', handleWindowPointerUp, true);
        window.removeEventListener('mouseup', handleWindowMouseUp, true);
        window.removeEventListener('blur', finishZoomDrag);
        if (activePointerId !== null) {
          try {
            if (captureTarget?.hasPointerCapture?.(activePointerId)) {
              captureTarget.releasePointerCapture(activePointerId);
            }
          } catch {
            // Ignore synthetic capture release errors
          }
        }
        setNavBodyCursor(null);
        if (activeDragCleanupRef.current === teardown) {
          activeDragCleanupRef.current = null;
        }
      };

      const finishZoomDrag = () => {
        teardown();
        if (!isZoomDraggingRef.current) return;
        isZoomDraggingRef.current = false;
        broadcastCameraImmediate();
        setIsZoomDragging(false);
        commitNavStateImmediate();
      };

      const handleWindowPointerMove = (ev: PointerEvent) => {
        if (!isZoomDraggingRef.current) return;
        if (
          activePointerId !== null &&
          typeof ev.pointerId === 'number' &&
          ev.pointerId !== activePointerId
        ) {
          return;
        }
        if (isTouchDrag) {
          if (isCanvasMultiTouchActive()) return;
          if (ev.cancelable) ev.preventDefault();
        }
        if (!isTouchDrag && ev.pointerType !== 'touch' && typeof ev.buttons === 'number' && ev.buttons === 0) {
          finishZoomDrag();
          return;
        }
        const dx = ev.clientX - zoomDragStartRef.current.clientX;
        const { anchorX, anchorY, startZoom, startPan } = zoomDragStartRef.current;
        const nextZoom = Math.min(MAX_ZOOM, Math.max(zoomFloor(), startZoom * Math.exp(dx * 0.007)));
        const ratio = nextZoom / startZoom;
        zoomRef.current = nextZoom;
        panRef.current = clampPan(
          {
            x: anchorX - (anchorX - startPan.x) * ratio,
            y: anchorY - (anchorY - startPan.y) * ratio,
          },
          nextZoom,
          rotationRef.current
        );
        scheduleCameraBroadcast();
      };

      const handleWindowPointerUp = (ev: PointerEvent) => {
        if (
          activePointerId !== null &&
          typeof ev.pointerId === 'number' &&
          ev.pointerId !== activePointerId &&
          (isTouchDrag || typeof ev.buttons !== 'number' || ev.buttons !== 0)
        ) {
          return;
        }
        finishZoomDrag();
      };

      const handleWindowMouseUp = (ev: MouseEvent) => {
        if (isTouchDrag) return;
        if (typeof ev.buttons !== 'number' || ev.buttons === 0) {
          finishZoomDrag();
        }
      };

      isZoomDraggingRef.current = true;
      activeDragCleanupRef.current = teardown;
      window.addEventListener('pointermove', handleWindowPointerMove, {
        passive: !isTouchDrag,
      });
      window.addEventListener('pointerup', handleWindowPointerUp, true);
      window.addEventListener('pointercancel', handleWindowPointerUp, true);
      window.addEventListener('mouseup', handleWindowMouseUp, true);
      window.addEventListener('blur', finishZoomDrag);
      setNavBodyCursor('zoom-in');
      setIsZoomDragging(true);
    },
    [
      broadcastCameraImmediate,
      cancelSmoothWheelZoom,
      clampPan,
      commitNavStateImmediate,
      scheduleCameraBroadcast,
      setNavBodyCursor,
    ]
  );

  useEffect(() => {
    hasInitializedCenterRef.current = false;
  }, [activeDocumentId]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    let prevWidth = viewport.clientWidth;
    let prevHeight = viewport.clientHeight;

    if (!hasInitializedCenterRef.current && prevWidth > 0 && prevHeight > 0) {
      const initialZoom = calculateAdaptiveZoom(dimensionsRef.current, viewport);
      centerCanvas(initialZoom);
      hasInitializedCenterRef.current = true;
    }

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width <= 0 || height <= 0) continue;

        if (!hasInitializedCenterRef.current || prevWidth <= 0 || prevHeight <= 0) {
          // Guard against double-shifting pan when initialized while viewport was 0x0 before layout
          const initialZoom = !hasInitializedCenterRef.current
            ? calculateAdaptiveZoom(dimensionsRef.current, viewport)
            : zoomRef.current;
          centerCanvas(initialZoom);
          hasInitializedCenterRef.current = true;
        } else {
          const dx = (width - prevWidth) / 2;
          const dy = (height - prevHeight) / 2;
          // BUG #19: use the shared `clampPan` (World-aware in notebook mode)
          // instead of `clampPanToViewport`, which would snap the pan back to
          // single-page bounds and fight the continuous-scroll clamp.
          const nextPan = clampPan(
            { x: panRef.current.x + dx, y: panRef.current.y + dy },
            zoomRef.current,
            rotationRef.current
          );
          if (nextPan.x !== panRef.current.x || nextPan.y !== panRef.current.y) {
            panRef.current = nextPan;
            scheduleCameraBroadcast('resize');
            scheduleNavStateCommit();
          }
        }

        prevWidth = width;
        prevHeight = height;
      }
    });

    ro.observe(viewport);
    return () => ro.disconnect();
  }, [centerCanvas, clampPan, scheduleCameraBroadcast, scheduleNavStateCommit, activeDocumentId, appView]);

  // Mouse wheel smooth exponential zoom + 100% soft detent + trackpad pinch & two-finger pan (#5.7, #5.17)
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    let cachedWheelRect: DOMRect | null = viewport.getBoundingClientRect();
    let lastTrackpadPanMs = -1;
    let lastZoomDetentToastMs = -1;
    const activePenIds = new Set<number>();
    let lastPenContactLiftMs = -Infinity;
    const trackPenDown = (ev: PointerEvent) => {
      if (ev.pointerType === 'pen') {
        activePenIds.add(ev.pointerId);
      }
    };
    const trackPenEnd = (ev: PointerEvent) => {
      if (ev.pointerType === 'pen' && activePenIds.delete(ev.pointerId)) {
        lastPenContactLiftMs =
          typeof performance !== 'undefined' ? performance.now() : Date.now();
      }
    };
    const resetPenTracking = () => {
      if (activePenIds.size > 0) {
        activePenIds.clear();
        lastPenContactLiftMs =
          typeof performance !== 'undefined' ? performance.now() : Date.now();
      }
    };
    const refreshWheelRect = () => {
      cachedWheelRect = viewport.getBoundingClientRect();
    };
    const wheelRo = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(refreshWheelRect) : null;
    wheelRo?.observe(viewport);
    window.addEventListener('resize', refreshWheelRect);
    window.addEventListener('pointerdown', trackPenDown, true);
    window.addEventListener('pointerup', trackPenEnd, true);
    window.addEventListener('pointercancel', trackPenEnd, true);
    window.addEventListener('blur', resetPenTracking);

    const stepSmoothWheelZoom = (now: number) => {
      const anim = wheelZoomAnimRef.current;
      anim.rafId = null;
      if (!anim.active) return;

      const dt = Math.min(0.05, Math.max(0.001, (now - anim.lastTs) / 1000));
      anim.lastTs = now;

      const cur = zoomRef.current;
      const target = anim.targetZoom;
      const logDiff = Math.log(target) - Math.log(cur);

      if (Math.abs(logDiff) < 0.0005) {
        if (Math.abs(target - cur) > 1e-6) {
          const ratio = target / cur;
          panRef.current = clampPan(
            {
              x: anim.anchorX - (anim.anchorX - panRef.current.x) * ratio,
              y: anim.anchorY - (anim.anchorY - panRef.current.y) * ratio,
            },
            target,
            rotationRef.current
          );
          zoomRef.current = target;
        }
        anim.active = false;
        broadcastCameraImmediate();
        commitNavStateImmediate();
        return;
      }

      const alpha = 1 - Math.exp(-dt * 24);
      const nextZoom = Math.min(MAX_ZOOM, Math.max(zoomFloor(), Math.exp(Math.log(cur) + logDiff * alpha)));
      const ratio = nextZoom / cur;
      panRef.current = clampPan(
        {
          x: anim.anchorX - (anim.anchorX - panRef.current.x) * ratio,
          y: anim.anchorY - (anim.anchorY - panRef.current.y) * ratio,
        },
        nextZoom,
        rotationRef.current
      );
      zoomRef.current = nextZoom;
      emitCameraToSubscribers();
      anim.rafId = requestAnimationFrame(stepSmoothWheelZoom);
    };

    const handleWheel = (e: WheelEvent) => {
      // Let floating HUD popovers / native occluders (e.g. Quick Palette in edit mode)
      // handle mouse-wheel scrolling natively instead of zooming/panning the document.
      const rawTarget = e.target as Node | null;
      const targetEl =
        rawTarget && typeof (rawTarget as Element).closest === 'function'
          ? (rawTarget as Element)
          : (rawTarget?.parentElement ?? null);
      if (targetEl && targetEl.closest('[data-native-occluder="true"]')) {
        return;
      }

      e.preventDefault();

      const viewportRect = cachedWheelRect || viewport.getBoundingClientRect();
      const mouseX = e.clientX - viewportRect.left;
      const mouseY = e.clientY - viewportRect.top;

      let deltaY = e.deltaY;
      let deltaX = e.deltaX;
      if (e.deltaMode === 1) {
        deltaY *= 28;
        deltaX *= 28;
      } else if (e.deltaMode === 2) {
        deltaY *= 500;
        deltaX *= 500;
      }

      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const recentTrackpadPan = lastTrackpadPanMs > 0 && nowMs - lastTrackpadPanMs < 180;
      const wheelAction = useUiStore.getState().appSettings.modifierKeys.mouseWheel;
      const gesture = classifyWheelGesture(
        {
          deltaX: e.deltaX,
          deltaY: e.deltaY,
          deltaMode: e.deltaMode,
          ctrlKey: Boolean(e.ctrlKey),
          metaKey: Boolean(e.metaKey),
          shiftKey: Boolean(e.shiftKey),
        },
        wheelAction,
        recentTrackpadPan
      );

      if (gesture.kind === 'brush-size') {
        cancelSmoothWheelZoom();
        const dir: -1 | 1 = deltaY < 0 ? 1 : -1;
        const toolState = useToolStore.getState();
        if (toolState.tool === 'liquify') {
          const nextSize = Math.max(
            4,
            Math.min(500, Math.round(stepBrushSizePreset(toolState.liquifySettings.size, dir)))
          );
          toolStoreActions.updateLiquifySettings({ size: nextSize });
        } else if (
          toolState.tool === 'fill' &&
          toolState.fillSettings.method === 'paint-unfilled'
        ) {
          const nextSize = Math.max(
            2,
            Math.min(
              300,
              Math.round(stepBrushSizePreset(toolState.fillSettings.brushSize ?? 24, dir))
            )
          );
          toolStoreActions.updateFillSettings({ brushSize: nextSize });
        } else {
          const nextSize = stepBrushSizePreset(toolState.brushSettings.size, dir);
          toolStoreActions.updateBrushSettings({ size: nextSize });
        }
        return;
      }

      if (gesture.kind === 'pan') {
        // Windows 10/11 Pen Panning / DirectManipulation synthesizes small-delta pixel wheel
        // events during stylus drags under Windows Ink. Never hijack active stylus strokes into Pan!
        const isPenContactActive =
          activePenIds.size > 0 ||
          (lastPenContactLiftMs > 0 && nowMs - lastPenContactLiftMs < 80);
        const isSmallSyntheticPenWheel =
          e.deltaMode === 0 && (Math.abs(e.deltaX) > 0 || Math.abs(e.deltaY) < 40);
        if (isPenContactActive && (gesture.isTrackpadPan || isSmallSyntheticPenWheel)) {
          return;
        }
        cancelSmoothWheelZoom();
        if (gesture.isTrackpadPan) {
          lastTrackpadPanMs = nowMs;
        }
        const scrollX = e.shiftKey && Math.abs(deltaX) < 0.01 ? deltaY : deltaX;
        const scrollY = e.shiftKey && Math.abs(deltaX) < 0.01 ? 0 : deltaY;
        panRef.current = clampPan({
          x: panRef.current.x - scrollX,
          y: panRef.current.y - scrollY,
        });
        scheduleCameraBroadcast();
        scheduleNavStateCommit();
        return;
      }

      if (gesture.kind === 'pinch-zoom') {
        // Trackpad pinch: immediate direct zoom with responsive gain (zero interpolation lag)
        cancelSmoothWheelZoom();
        const currentZoom = zoomRef.current;
        const rawNext = Math.min(
          MAX_ZOOM,
          Math.max(zoomFloor(), currentZoom * Math.exp(-deltaY * gesture.gain))
        );
        if (Math.abs(rawNext - currentZoom) > 0.00001) {
          const ratio = rawNext / currentZoom;
          zoomRef.current = rawNext;
          panRef.current = clampPan(
            {
              x: mouseX - (mouseX - panRef.current.x) * ratio,
              y: mouseY - (mouseY - panRef.current.y) * ratio,
            },
            rawNext,
            rotationRef.current
          );
          scheduleCameraBroadcast();
          scheduleNavStateCommit();
        }
        return;
      }

      // Discrete mouse wheel zoom: rAF-driven smooth exponential interpolation + 100% soft detent
      const anim = wheelZoomAnimRef.current;
      const baseRaw = anim.active ? anim.rawZoomTarget : zoomRef.current;
      // Bug #16: clamp the wheel target to the DYNAMIC floor (world minZoom in
      // notebook mode), not the global MIN_ZOOM — otherwise `cur` (clamped to
      // zoomFloor in stepSmoothWheelZoom) never reaches `target` and the rAF
      // loop spins forever.
      const nextRaw = Math.min(MAX_ZOOM, Math.max(zoomFloor(), baseRaw * Math.exp(-deltaY * gesture.gain)));
      const detent = applyZoomSoftDetent(baseRaw, nextRaw);
      const targetZoom = detent.zoom;

      if (detent.snappedTo100 && nowMs - lastZoomDetentToastMs > 450) {
        lastZoomDetentToastMs = nowMs;
        dispatchActionToast(t('Zoom 100%'), 'nav');
      }

      if (Math.abs(targetZoom - zoomRef.current) > 0.00001) {
        anim.targetZoom = targetZoom;
        anim.rawZoomTarget = targetZoom;
        anim.anchorX = mouseX;
        anim.anchorY = mouseY;
        if (!anim.active) {
          anim.active = true;
          anim.lastTs = nowMs;
        }
        if (anim.rafId === null) {
          anim.rafId = requestAnimationFrame(stepSmoothWheelZoom);
        }
        scheduleNavStateCommit();
      }
    };

    viewport.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      cancelSmoothWheelZoom();
      wheelRo?.disconnect();
      window.removeEventListener('resize', refreshWheelRect);
      window.removeEventListener('pointerdown', trackPenDown, true);
      window.removeEventListener('pointerup', trackPenEnd, true);
      window.removeEventListener('pointercancel', trackPenEnd, true);
      window.removeEventListener('blur', resetPenTracking);
      viewport.removeEventListener('wheel', handleWheel);
    };
  }, [
    activeDocumentId,
    appView,
    broadcastCameraImmediate,
    cancelSmoothWheelZoom,
    clampPan,
    commitNavStateImmediate,
    emitCameraToSubscribers,
    scheduleCameraBroadcast,
    scheduleNavStateCommit,
  ]);

  const cancelActiveNavDrag = useCallback(() => {
    const wasInteracting =
      isPanningRef.current || isRotatingRef.current || isZoomDraggingRef.current;
    activeDragCleanupRef.current?.();
    activeDragCleanupRef.current = null;
    if (isPanningRef.current) {
      isPanningRef.current = false;
      setIsPanning(false);
    }
    if (isRotatingRef.current) {
      isRotatingRef.current = false;
      setIsRotating(false);
    }
    if (isZoomDraggingRef.current) {
      isZoomDraggingRef.current = false;
      setIsZoomDragging(false);
    }
    if (wasInteracting) {
      broadcastCameraImmediate();
      commitNavStateImmediate();
    }
  }, [broadcastCameraImmediate, commitNavStateImmediate]);

  // Multi-touch studio gestures: configurable 2-finger pinch/pan/rotate, 2/3/4-finger tap,
  // 3-finger swipe, and optional quick pinch-in to fit canvas (#5.7)
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const recognizer = new MultiTouchGestureRecognizer();
    let cachedRect: DOMRect | null = null;
    let touchSnappedCardinal: number | null = null;
    let touchRawRotation = 0;
    let threeFingerScrubBaseSize: number | null = null;

    const syncGlobalTouchCount = () => {
      activeCanvasMultiTouchCount = recognizer.getActiveTouchCount();
    };

    const syncRecognizerOptions = () => {
      const tg = useUiStore.getState().appSettings.touchGestures;
      recognizer.setOptions({
        enablePan: tg.twoFingerSwipe !== 'disable',
        enablePinch: tg.twoFingerPinch !== 'disable',
        enableRotate: tg.twoFingerRotation !== 'disable',
        rotationEngageDeg: tg.rotationEngageThresholdDeg,
        enableThreeFingerSwipe: tg.threeFingerSwipe !== 'disable',
        quickPinchFit: tg.quickPinchFit,
        palmRejectEnabled: tg.palmRejection !== 'off',
      });
      return tg;
    };

    // The stylus touched down. A single lingering contact is an orphaned palm touch whose pointerup
    // was dropped by the OS; clear it so future 1-finger pans stay unblocked. Two or more are the
    // drawing hand: drop them too, so they neither move the canvas nor count as an undo/redo tap.
    const yieldToPen = () => {
      if (recognizer.getActiveTouchCount() === 0) return;
      const wasGesture = recognizer.isGestureActive();
      if (wasGesture && useUiStore.getState().appSettings.touchGestures.palmRejection === 'off') {
        return;
      }
      recognizer.reset();
      cachedRect = null;
      threeFingerScrubBaseSize = null;
      syncGlobalTouchCount();
      if (wasGesture) {
        broadcastCameraImmediate();
        commitNavStateImmediate();
      }
    };

    const handleTouchDown = (e: PointerEvent) => {
      if (e.pointerType === 'pen') {
        yieldToPen();
        return;
      }
      if (e.pointerType !== 'touch') return;
      if (isWorkspaceInteractionActive()) return;
      if (
        document.querySelector('[role="dialog"]:not([data-allow-canvas-nav="true"])') ||
        useUiStore.getState().isSettingsModalOpen
      ) {
        return;
      }

      const tg = syncRecognizerOptions();
      if (!tg.enableTouchGestures) {
        return;
      }
      if (tg.palmRejection !== 'off' && isPenBlockingTouchGestures()) {
        return;
      }

      const res = recognizer.onPointerDown({
        pointerId: e.pointerId,
        clientX: e.clientX,
        clientY: e.clientY,
        timestampMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
        width: e.width,
        height: e.height,
        isPrimary: e.isPrimary,
      });
      syncGlobalTouchCount();

      if (res.gestureActive) {
        e.preventDefault();
        // Smooth handoff from single-finger pan/rotate/zoom into multi-touch transform
        cancelActiveNavDrag();
        cancelSmoothWheelZoom();
        cachedRect = viewport.getBoundingClientRect();
        touchRawRotation = rotationRef.current;
        touchSnappedCardinal =
          Math.abs(touchRawRotation - Math.round(touchRawRotation / 90) * 90) < 0.05
            ? Math.round(touchRawRotation / 90) * 90
            : null;
        if (recognizer.getActiveTouchCount() === 3 && tg.threeFingerSwipe === 'brush-size') {
          threeFingerScrubBaseSize = getActiveTouchScrubBaseSize();
        }
      }
    };

    const handleTouchMove = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      if (recognizer.getActiveTouchCount() === 0) return;

      const tg = syncRecognizerOptions();
      if (!tg.enableTouchGestures) {
        recognizer.reset();
        syncGlobalTouchCount();
        return;
      }

      const out = recognizer.onPointerMove({
        pointerId: e.pointerId,
        clientX: e.clientX,
        clientY: e.clientY,
        timestampMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
        width: e.width,
        height: e.height,
      });

      if (out.threeFingerSwipeActive) {
        e.preventDefault();
        if (tg.threeFingerSwipe === 'brush-size') {
          if (threeFingerScrubBaseSize === null) {
            threeFingerScrubBaseSize = getActiveTouchScrubBaseSize();
          }
          const nextSize = applyTouchBrushSizeScrub(
            threeFingerScrubBaseSize,
            out.threeFingerTotalDx ?? 0
          );
          if (tg.showGestureToasts) {
            dispatchActionToast(`${Math.round(nextSize)} px`, 'tool');
          }
        }
        return;
      }

      if (!out.transformActive) return;

      e.preventDefault();
      cancelSmoothWheelZoom();

      if (out.quickPinchFitTriggered) {
        resetZoomAndCenter();
        return;
      }

      const rect = cachedRect || viewport.getBoundingClientRect();
      const anchorX = out.midX - rect.left;
      const anchorY = out.midY - rect.top;

      // 1. Pan
      let panX = panRef.current.x + out.deltaPanX;
      let panY = panRef.current.y + out.deltaPanY;

      // 2. Pinch zoom around two-finger midpoint
      const curZoom = zoomRef.current;
      const nextZoom = Math.min(MAX_ZOOM, Math.max(zoomFloor(), curZoom * out.scaleFactor));
      if (Math.abs(nextZoom - curZoom) > 0.00001) {
        const ratio = nextZoom / curZoom;
        panX = anchorX - (anchorX - panX) * ratio;
        panY = anchorY - (anchorY - panY) * ratio;
        zoomRef.current = nextZoom;
      }

      // 3. Rotation around two-finger midpoint (cardinal detent / 15° steps / free)
      if (Math.abs(out.deltaAngleDeg) > 0.0001) {
        touchRawRotation += out.deltaAngleDeg;
        const effectiveSnapMode =
          tg.twoFingerRotation === 'rotate-canvas-snap' ? 'step-15' : tg.rotationSnapMode;
        let targetAngle = touchRawRotation;
        if (effectiveSnapMode === 'step-15') {
          const detent = applyRotationDetent(touchRawRotation, touchSnappedCardinal, true);
          touchSnappedCardinal = detent.snappedCardinal;
          targetAngle = detent.angleDeg;
        } else if (effectiveSnapMode === 'cardinal') {
          const detent = applyRotationDetent(touchRawRotation, touchSnappedCardinal, false);
          touchSnappedCardinal = detent.snappedCardinal;
          if (detent.newlySnapped && detent.displayCardinalDeg !== null && tg.showGestureToasts) {
            dispatchActionToast(t('Rotation {deg}°', { deg: detent.displayCardinalDeg }), 'nav');
          }
          targetAngle = detent.angleDeg;
        }
        const appliedDelta = targetAngle - rotationRef.current;
        if (Math.abs(appliedDelta) > 0.0001) {
          const dRad = (appliedDelta * Math.PI) / 180;
          const cos = Math.cos(dRad);
          const sin = Math.sin(dRad);
          const rx = panX - anchorX;
          const ry = panY - anchorY;
          panX = anchorX + rx * cos - ry * sin;
          panY = anchorY + rx * sin + ry * cos;
          rotationRef.current = targetAngle;
        }
      }

      panRef.current = clampPan({ x: panX, y: panY }, zoomRef.current, rotationRef.current);
      scheduleCameraBroadcast();
    };

    const handleTouchUp = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      const out = recognizer.onPointerUp(
        e.pointerId,
        typeof performance !== 'undefined' ? performance.now() : Date.now()
      );
      syncGlobalTouchCount();
      if (out.endedTransform) {
        cachedRect = null;
        broadcastCameraImmediate();
        commitNavStateImmediate();
      }
      if (out.endedThreeFingerSwipe) {
        threeFingerScrubBaseSize = null;
        const tg = useUiStore.getState().appSettings.touchGestures;
        if (tg.threeFingerSwipe === 'toggle-palettes' && (out.threeFingerSwipeDirection === 'down' || out.threeFingerSwipeDirection === 'up')) {
          executeTouchGestureAction('toggle-palettes', { showToasts: tg.showGestureToasts });
        } else if (tg.threeFingerSwipe === 'clear-layer' && (out.threeFingerSwipeDirection === 'left' || out.threeFingerSwipeDirection === 'right')) {
          executeTouchGestureAction('clear-layer', { showToasts: tg.showGestureToasts });
        }
      }

      const fingerCount = out.tapFingerCount ?? (out.tapAction === 'undo' ? 2 : out.tapAction === 'redo' ? 3 : 0);
      if (fingerCount >= 2) {
        const tg = useUiStore.getState().appSettings.touchGestures;
        if (!tg.enableTouchGestures) return;
        const configuredAction =
          fingerCount === 2
            ? tg.twoFingerTap
            : fingerCount === 3
              ? tg.threeFingerTap
              : tg.fourFingerTap;
        executeTouchGestureAction(configuredAction, {
          onUndo: onUndoRef.current,
          onRedo: onRedoRef.current,
          onResetZoom: resetZoomAndCenter,
          onZoomActualSize: resetZoomTo100,
          onResetRotation: resetRotation,
          onResetViewFlip: resetViewFlip,
          onFlipHorizontal: toggleFlipHorizontal,
          onFlipVertical: toggleFlipVertical,
          clientX: out.tapMidX,
          clientY: out.tapMidY,
          showToasts: tg.showGestureToasts,
        });
      }
    };

    const handleTouchCancel = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      const out = recognizer.onPointerCancel(e.pointerId);
      syncGlobalTouchCount();
      if (out.endedTransform) {
        cachedRect = null;
        broadcastCameraImmediate();
        commitNavStateImmediate();
      }
      if (out.endedThreeFingerSwipe) {
        threeFingerScrubBaseSize = null;
      }
    };

    const handleResetTouch = () => {
      recognizer.reset();
      cachedRect = null;
      threeFingerScrubBaseSize = null;
      syncGlobalTouchCount();
    };

    viewport.addEventListener('pointerdown', handleTouchDown, { capture: true });
    window.addEventListener('pointermove', handleTouchMove, { passive: false });
    window.addEventListener('pointerup', handleTouchUp, true);
    window.addEventListener('pointercancel', handleTouchCancel, true);
    window.addEventListener('blur', handleResetTouch);
    const unsubscribePenContact = subscribePenContactStart(yieldToPen);

    return () => {
      unsubscribePenContact();
      handleResetTouch();
      viewport.removeEventListener('pointerdown', handleTouchDown, { capture: true });
      window.removeEventListener('pointermove', handleTouchMove);
      window.removeEventListener('pointerup', handleTouchUp, true);
      window.removeEventListener('pointercancel', handleTouchCancel, true);
      window.removeEventListener('blur', handleResetTouch);
    };
  }, [
    activeDocumentId,
    appView,
    broadcastCameraImmediate,
    cancelActiveNavDrag,
    cancelSmoothWheelZoom,
    clampPan,
    commitNavStateImmediate,
    resetRotation,
    resetViewFlip,
    resetZoomAndCenter,
    resetZoomTo100,
    scheduleCameraBroadcast,
    toggleFlipHorizontal,
    toggleFlipVertical,
  ]);

  // Modifier state tracking (Space, Shift, Ctrl, Alt) for navigation & modifier-key drag modes
  useEffect(() => {
    const syncModifierState = (shift: boolean, ctrl: boolean, alt: boolean) => {
      if (isShiftDownRef.current !== shift) {
        isShiftDownRef.current = shift;
        setIsShiftDown(shift);
      }
      if (isCtrlDownRef.current !== ctrl) {
        isCtrlDownRef.current = ctrl;
        setIsCtrlDown(ctrl);
      }
      if (isAltDownRef.current !== alt) {
        isAltDownRef.current = alt;
        setIsAltDown(alt);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      if (isEditableNavElement(targetEl)) {
        return;
      }
      if (
        document.querySelector('[role="dialog"]:not([data-allow-canvas-nav="true"])') ||
        useUiStore.getState().isSettingsModalOpen
      ) {
        return;
      }

      const isMac = detectShortcutPlatform() === 'mac';
      const nextShift = e.key === 'Shift' ? true : Boolean(e.shiftKey);
      const nextCtrl = isMac
        ? e.key === 'Control' || e.key === 'Meta'
          ? true
          : Boolean(e.ctrlKey || e.metaKey)
        : e.key === 'Control'
          ? true
          : Boolean(e.ctrlKey);
      const nextAlt = e.key === 'Alt' ? true : Boolean(e.altKey);
      syncModifierState(nextShift, nextCtrl, nextAlt);

      // Space key for Pan / Rotate / Scrubby Zoom (skip Alt+Space when unmapped so Animation playback can use it).
      // Blur focused non-text controls (checkbox, range, select, button) so Space NEVER toggles
      // checkboxes or reopens dropdowns when initiating canvas Space-pan (#5.3).
      const altSpaceBound = useUiStore.getState().appSettings.modifierKeys.altSpace !== 'none';
      if (isSpaceKeyEvent(e) && (!e.altKey || altSpaceBound)) {
        e.preventDefault();
        if (targetEl && isNonTextFocusableControl(targetEl)) {
          targetEl.blur?.();
        }
        if (!isSpaceDownRef.current) {
          isSpaceDownRef.current = true;
          setIsSpaceDown(true);
        }
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const isMac = detectShortcutPlatform() === 'mac';
      const nextShift = e.key === 'Shift' ? false : Boolean(e.shiftKey);
      const nextCtrl = isMac
        ? e.key === 'Control' || e.key === 'Meta'
          ? false
          : Boolean(e.ctrlKey || e.metaKey)
        : e.key === 'Control'
          ? false
          : Boolean(e.ctrlKey);
      const nextAlt = e.key === 'Alt' ? false : Boolean(e.altKey);
      syncModifierState(nextShift, nextCtrl, nextAlt);

      if (isSpaceKeyEvent(e) && isSpaceDownRef.current) {
        isSpaceDownRef.current = false;
        setIsSpaceDown(false);
      }
    };

    const resetAllNavState = () => {
      cancelSmoothWheelZoom();
      const wasInteracting =
        isPanningRef.current || isRotatingRef.current || isZoomDraggingRef.current;
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
      setNavBodyCursor(null);
      if (isSpaceDownRef.current) {
        isSpaceDownRef.current = false;
        setIsSpaceDown(false);
      }
      syncModifierState(false, false, false);
      if (isPanningRef.current) {
        isPanningRef.current = false;
        setIsPanning(false);
      }
      if (isRotatingRef.current) {
        isRotatingRef.current = false;
        setIsRotating(false);
      }
      if (isZoomDraggingRef.current) {
        isZoomDraggingRef.current = false;
        setIsZoomDragging(false);
      }
      if (wasInteracting) {
        broadcastCameraImmediate();
        commitNavStateImmediate();
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        resetAllNavState();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    // Capture phase ensures child stopPropagation() cannot swallow Space/modifier keyup
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('blur', resetAllNavState);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('blur', resetAllNavState);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [broadcastCameraImmediate, cancelSmoothWheelZoom, commitNavStateImmediate, setNavBodyCursor]);

  useEffect(() => {
    const handleAuxClick = (e: MouseEvent) => {
      if (e.button === 1) {
        e.preventDefault();
      }
    };
    window.addEventListener('auxclick', handleAuxClick);
    return () => window.removeEventListener('auxclick', handleAuxClick);
  }, []);

  const getViewportSize = useCallback((): { width: number; height: number } => {
    const vp = viewportRef.current;
    return { width: vp?.clientWidth ?? 0, height: vp?.clientHeight ?? 0 };
  }, []);

  const navigation = useMemo<CanvasNavigationHandle>(
    () => ({
      zoomRef,
      panRef,
      rotationRef,
      flipXRef,
      flipYRef,
      getCameraState,
      subscribeCamera,
      setPanLive,
      setZoomLive,
      setCameraLive,
      rotateBy,
      commitCameraState: commitNavStateImmediate,
      cancelActiveNavDrag,
      getViewportSize,
    }),
    [
      getCameraState,
      subscribeCamera,
      setPanLive,
      setZoomLive,
      setCameraLive,
      rotateBy,
      commitNavStateImmediate,
      cancelActiveNavDrag,
      getViewportSize,
    ]
  );

  const activeHeldModifierAction = resolveHeldKeyModifierAction(
    { ctrl: isCtrlDown, shift: isShiftDown, alt: isAltDown, space: isSpaceDown },
    useUiStore.getState().appSettings.modifierKeys
  );
  const isRotateModifier = activeHeldModifierAction === 'rotate';

  return {
    viewportRef,
    navigation,
    zoom,
    pan,
    rotation,
    flipX,
    flipY,
    zoomRef,
    panRef,
    rotationRef,
    flipXRef,
    flipYRef,
    getCameraState,
    subscribeCamera,
    isSpaceDown,
    isShiftDown,
    isCtrlDown,
    isAltDown,
    heldModifierAction: activeHeldModifierAction,
    isRotateModifier,
    isPanning,
    isRotating,
    isZoomDragging,
    startPan,
    startRotate,
    startZoomDrag,
    zoomIn,
    zoomOut,
    zoomToViewportCenter,
    resetZoomAndCenter,
    resetZoomTo100,
    resetRotation,
    rotateBy,
    toggleFlipHorizontal,
    toggleFlipVertical,
    resetViewFlip,
    setZoom,
    setPan,
    setPanLive,
    setZoomLive,
    setCameraLive,
    commitCameraState: commitNavStateImmediate,
    setRotation,
    centerCanvas,
  };
}
