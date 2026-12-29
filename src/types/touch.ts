import type { ToolType } from './editor';

export type TouchSingleSwipeMode =
  | 'same-tool'
  | 'different-tool'
  | 'move-canvas'
  | 'eyedropper'
  | 'rotate-canvas'
  | 'zoom-canvas'
  | 'disable';

export type TouchSingleSwipeNoToolMode =
  | 'move-canvas'
  | 'eyedropper'
  | 'rotate-canvas'
  | 'zoom-canvas'
  | 'disable';

export type TouchTwoFingerSwipeAction = 'move-canvas' | 'disable';
export type TouchTwoFingerPinchAction = 'zoom-canvas' | 'disable';
export type TouchTwoFingerRotateAction = 'rotate-canvas' | 'rotate-canvas-snap' | 'disable';

export type TouchTapAction =
  | 'disable'
  | 'undo'
  | 'redo'
  | 'reset-display'
  | 'reset-zoom'
  | 'zoom-100'
  | 'reset-rotation'
  | 'flip-horizontal'
  | 'flip-vertical'
  | 'toggle-palettes'
  | 'quick-palette'
  | 'swap-colors'
  | 'eyedropper'
  | 'clear-layer';

export type TouchThreeFingerSwipeAction =
  | 'disable'
  | 'brush-size'
  | 'toggle-palettes'
  | 'clear-layer';

export type TouchLongPressAction = 'eyedropper' | 'quick-palette' | 'disable';

export type TouchPaletteTapAction =
  | 'disable'
  | 'undo'
  | 'redo'
  | 'reset-display'
  | 'toggle-palettes'
  | 'swap-colors';

export type TouchNavigatorTapAction =
  | 'disable'
  | 'reset-display'
  | 'reset-zoom'
  | 'zoom-100'
  | 'reset-rotation'
  | 'flip-horizontal'
  | 'undo'
  | 'redo';

export type TouchRotationSnapMode = 'cardinal' | 'step-15' | 'free';

export type TouchPalmRejectionMode = 'smart' | 'pen-only' | 'off';

export type TouchWorkflowPresetId =
  | 'studio-default'
  | 'pen-only-pan'
  | 'dual-tool-eraser'
  | 'dual-tool-blend';

export interface TouchGestureSettings {
  /** Master toggle for multi-touch gestures (2/3/4-finger pan, pinch, rotate, taps, swipes). */
  enableTouchGestures: boolean;

  // --- Canvas operation ---
  /** Allow single-finger touch on canvas to draw / operate tools. */
  useToolsWithFinger: boolean;
  /** Single-finger swipe behavior when `useToolsWithFinger` is enabled. */
  singleSwipe: TouchSingleSwipeMode;
  /** Single-finger swipe behavior when `useToolsWithFinger` is disabled (pen-only drawing). */
  singleSwipeNoTool: TouchSingleSwipeNoToolMode;
  /** Dedicated tool used by finger when `singleSwipe === 'different-tool'`. */
  fingerTool: ToolType;

  twoFingerSwipe: TouchTwoFingerSwipeAction;
  twoFingerPinch: TouchTwoFingerPinchAction;
  twoFingerRotation: TouchTwoFingerRotateAction;
  twoFingerTap: TouchTapAction;
  threeFingerTap: TouchTapAction;
  fourFingerTap: TouchTapAction;
  threeFingerSwipe: TouchThreeFingerSwipeAction;

  // --- Touch & hold ---
  longPressAction: TouchLongPressAction;
  longPressDelayMs: number;

  // --- Palette ---
  paletteTwoFingerTap: TouchPaletteTapAction;
  navigatorThreeFingerTap: TouchNavigatorTapAction;

  // --- Limit touch operation ---
  /** Blocks single-finger touch operation on docked and floating palettes (pen & mouse allowed). */
  disablePaletteOperationWithFinger: boolean;
  /** Blocks both finger and mouse operation on docked and floating palettes (stylus-only palettes). */
  disablePaletteOperationWithFingerOrMouse: boolean;

  // --- Fine-tuning & Palm rejection ---
  palmRejection: TouchPalmRejectionMode;
  penProximityGuardMs: number;
  rotationSnapMode: TouchRotationSnapMode;
  rotationEngageThresholdDeg: number;
  quickPinchFit: boolean;
  showGestureToasts: boolean;
}

export const TOUCH_LONG_PRESS_MIN_MS = 250;
export const TOUCH_LONG_PRESS_MAX_MS = 1000;
export const TOUCH_PEN_PROXIMITY_MIN_MS = 500;
export const TOUCH_PEN_PROXIMITY_MAX_MS = 6000;
export const TOUCH_ROTATION_THRESHOLD_MIN_DEG = 0;
export const TOUCH_ROTATION_THRESHOLD_MAX_DEG = 30;

export const FINGER_ASSIGNABLE_TOOLS: readonly ToolType[] = [
  'brush',
  'eraser',
  'retouch',
  'pipette',
  'liquify',
  'fill',
  'easy-fill',
  'select-lasso',
  'select-rect',
  'select-pen',
  'select-eraser',
  'decoration',
  'shape',
  'gradient',
  'pen',
  'object',
] as const;

export const DEFAULT_TOUCH_GESTURE_SETTINGS: TouchGestureSettings = {
  enableTouchGestures: true,

  useToolsWithFinger: true,
  singleSwipe: 'same-tool',
  singleSwipeNoTool: 'move-canvas',
  fingerTool: 'eraser',

  twoFingerSwipe: 'move-canvas',
  twoFingerPinch: 'zoom-canvas',
  twoFingerRotation: 'rotate-canvas',
  twoFingerTap: 'undo',
  threeFingerTap: 'redo',
  fourFingerTap: 'toggle-palettes',
  threeFingerSwipe: 'disable',

  longPressAction: 'eyedropper',
  longPressDelayMs: 450,

  paletteTwoFingerTap: 'disable',
  navigatorThreeFingerTap: 'reset-display',

  disablePaletteOperationWithFinger: false,
  disablePaletteOperationWithFingerOrMouse: false,

  palmRejection: 'smart',
  penProximityGuardMs: 2500,
  rotationSnapMode: 'cardinal',
  rotationEngageThresholdDeg: 8,
  quickPinchFit: false,
  showGestureToasts: true,
};

export const TOUCH_WORKFLOW_PRESETS: Record<
  TouchWorkflowPresetId,
  Partial<TouchGestureSettings>
> = {
  'studio-default': { ...DEFAULT_TOUCH_GESTURE_SETTINGS },
  'pen-only-pan': {
    enableTouchGestures: true,
    useToolsWithFinger: false,
    singleSwipeNoTool: 'move-canvas',
    twoFingerSwipe: 'move-canvas',
    twoFingerPinch: 'zoom-canvas',
    twoFingerRotation: 'rotate-canvas',
    twoFingerTap: 'undo',
    threeFingerTap: 'redo',
    fourFingerTap: 'toggle-palettes',
    longPressAction: 'eyedropper',
    palmRejection: 'pen-only',
  },
  'dual-tool-eraser': {
    enableTouchGestures: true,
    useToolsWithFinger: true,
    singleSwipe: 'different-tool',
    fingerTool: 'eraser',
    palmRejection: 'smart',
  },
  'dual-tool-blend': {
    enableTouchGestures: true,
    useToolsWithFinger: true,
    singleSwipe: 'different-tool',
    fingerTool: 'retouch',
    palmRejection: 'smart',
  },
};

const VALID_SINGLE_SWIPE = new Set<TouchSingleSwipeMode>([
  'same-tool',
  'different-tool',
  'move-canvas',
  'eyedropper',
  'rotate-canvas',
  'zoom-canvas',
  'disable',
]);

const VALID_SINGLE_SWIPE_NO_TOOL = new Set<TouchSingleSwipeNoToolMode>([
  'move-canvas',
  'eyedropper',
  'rotate-canvas',
  'zoom-canvas',
  'disable',
]);

const VALID_FINGER_TOOLS = new Set<ToolType>(FINGER_ASSIGNABLE_TOOLS);
const VALID_TWO_FINGER_SWIPE = new Set<TouchTwoFingerSwipeAction>(['move-canvas', 'disable']);
const VALID_TWO_FINGER_PINCH = new Set<TouchTwoFingerPinchAction>(['zoom-canvas', 'disable']);
const VALID_TWO_FINGER_ROTATE = new Set<TouchTwoFingerRotateAction>([
  'rotate-canvas',
  'rotate-canvas-snap',
  'disable',
]);
const VALID_TAP_ACTIONS = new Set<TouchTapAction>([
  'disable',
  'undo',
  'redo',
  'reset-display',
  'reset-zoom',
  'zoom-100',
  'reset-rotation',
  'flip-horizontal',
  'flip-vertical',
  'toggle-palettes',
  'quick-palette',
  'swap-colors',
  'eyedropper',
  'clear-layer',
]);
const VALID_THREE_FINGER_SWIPE = new Set<TouchThreeFingerSwipeAction>([
  'disable',
  'brush-size',
  'toggle-palettes',
  'clear-layer',
]);
const VALID_LONG_PRESS = new Set<TouchLongPressAction>(['eyedropper', 'quick-palette', 'disable']);
const VALID_PALETTE_TAP = new Set<TouchPaletteTapAction>([
  'disable',
  'undo',
  'redo',
  'reset-display',
  'toggle-palettes',
  'swap-colors',
]);
const VALID_NAVIGATOR_TAP = new Set<TouchNavigatorTapAction>([
  'disable',
  'reset-display',
  'reset-zoom',
  'zoom-100',
  'reset-rotation',
  'flip-horizontal',
  'undo',
  'redo',
]);
const VALID_ROTATION_SNAP = new Set<TouchRotationSnapMode>(['cardinal', 'step-15', 'free']);
const VALID_PALM_REJECTION = new Set<TouchPalmRejectionMode>(['smart', 'pen-only', 'off']);

export function resolveEffectiveSingleSwipeAction(
  settings: TouchGestureSettings
): TouchSingleSwipeMode {
  if (settings.useToolsWithFinger) {
    return settings.singleSwipe;
  }
  return settings.singleSwipeNoTool;
}

export function sanitizeTouchGestureSettings(
  raw: unknown,
  legacyPalmRejection?: TouchPalmRejectionMode | null
): TouchGestureSettings {
  const base: TouchGestureSettings = {
    ...DEFAULT_TOUCH_GESTURE_SETTINGS,
    ...(legacyPalmRejection && VALID_PALM_REJECTION.has(legacyPalmRejection)
      ? { palmRejection: legacyPalmRejection }
      : {}),
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base;
  }
  const obj = raw as Record<string, unknown>;
  const bool = (key: keyof TouchGestureSettings, fallback: boolean): boolean =>
    typeof obj[key] === 'boolean' ? (obj[key] as boolean) : fallback;
  const clampedInt = (
    key: keyof TouchGestureSettings,
    min: number,
    max: number,
    fallback: number
  ): number => {
    const val = obj[key];
    return typeof val === 'number' && Number.isFinite(val)
      ? Math.max(min, Math.min(max, Math.round(val)))
      : fallback;
  };
  const pickEnum = <T extends string>(
    key: keyof TouchGestureSettings,
    valid: ReadonlySet<T>,
    fallback: T
  ): T => (typeof obj[key] === 'string' && valid.has(obj[key] as T) ? (obj[key] as T) : fallback);

  const disableFingerOrMouse = bool(
    'disablePaletteOperationWithFingerOrMouse',
    base.disablePaletteOperationWithFingerOrMouse
  );
  const disableFinger =
    disableFingerOrMouse ||
    bool('disablePaletteOperationWithFinger', base.disablePaletteOperationWithFinger);

  return {
    enableTouchGestures: bool('enableTouchGestures', base.enableTouchGestures),
    useToolsWithFinger: bool('useToolsWithFinger', base.useToolsWithFinger),
    singleSwipe: pickEnum('singleSwipe', VALID_SINGLE_SWIPE, base.singleSwipe),
    singleSwipeNoTool: pickEnum(
      'singleSwipeNoTool',
      VALID_SINGLE_SWIPE_NO_TOOL,
      base.singleSwipeNoTool
    ),
    fingerTool: pickEnum('fingerTool', VALID_FINGER_TOOLS, base.fingerTool),
    twoFingerSwipe: pickEnum('twoFingerSwipe', VALID_TWO_FINGER_SWIPE, base.twoFingerSwipe),
    twoFingerPinch: pickEnum('twoFingerPinch', VALID_TWO_FINGER_PINCH, base.twoFingerPinch),
    twoFingerRotation: pickEnum(
      'twoFingerRotation',
      VALID_TWO_FINGER_ROTATE,
      base.twoFingerRotation
    ),
    twoFingerTap: pickEnum('twoFingerTap', VALID_TAP_ACTIONS, base.twoFingerTap),
    threeFingerTap: pickEnum('threeFingerTap', VALID_TAP_ACTIONS, base.threeFingerTap),
    fourFingerTap: pickEnum('fourFingerTap', VALID_TAP_ACTIONS, base.fourFingerTap),
    threeFingerSwipe: pickEnum(
      'threeFingerSwipe',
      VALID_THREE_FINGER_SWIPE,
      base.threeFingerSwipe
    ),
    longPressAction: pickEnum('longPressAction', VALID_LONG_PRESS, base.longPressAction),
    longPressDelayMs: clampedInt(
      'longPressDelayMs',
      TOUCH_LONG_PRESS_MIN_MS,
      TOUCH_LONG_PRESS_MAX_MS,
      base.longPressDelayMs
    ),
    paletteTwoFingerTap: pickEnum(
      'paletteTwoFingerTap',
      VALID_PALETTE_TAP,
      base.paletteTwoFingerTap
    ),
    navigatorThreeFingerTap: pickEnum(
      'navigatorThreeFingerTap',
      VALID_NAVIGATOR_TAP,
      base.navigatorThreeFingerTap
    ),
    disablePaletteOperationWithFinger: disableFinger,
    disablePaletteOperationWithFingerOrMouse: disableFingerOrMouse,
    palmRejection: pickEnum('palmRejection', VALID_PALM_REJECTION, base.palmRejection),
    penProximityGuardMs: clampedInt(
      'penProximityGuardMs',
      TOUCH_PEN_PROXIMITY_MIN_MS,
      TOUCH_PEN_PROXIMITY_MAX_MS,
      base.penProximityGuardMs
    ),
    rotationSnapMode: pickEnum('rotationSnapMode', VALID_ROTATION_SNAP, base.rotationSnapMode),
    rotationEngageThresholdDeg: clampedInt(
      'rotationEngageThresholdDeg',
      TOUCH_ROTATION_THRESHOLD_MIN_DEG,
      TOUCH_ROTATION_THRESHOLD_MAX_DEG,
      base.rotationEngageThresholdDeg
    ),
    quickPinchFit: bool('quickPinchFit', base.quickPinchFit),
    showGestureToasts: bool('showGestureToasts', base.showGestureToasts),
  };
}
