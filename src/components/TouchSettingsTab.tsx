import React from 'react';
import { Info, RotateCcw, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import type { ToolType } from '../types/editor';
import type { NotebookGridSize, NotebookLayoutMode } from '../utils/notebookContracts';
import {
  DEFAULT_TOUCH_GESTURE_SETTINGS,
  FINGER_ASSIGNABLE_TOOLS,
  TOUCH_LONG_PRESS_MAX_MS,
  TOUCH_LONG_PRESS_MIN_MS,
  TOUCH_PEN_PROXIMITY_MAX_MS,
  TOUCH_PEN_PROXIMITY_MIN_MS,
  TOUCH_ROTATION_THRESHOLD_MAX_DEG,
  TOUCH_ROTATION_THRESHOLD_MIN_DEG,
  TOUCH_WORKFLOW_PRESETS,
  TouchGestureSettings,
  TouchLongPressAction,
  TouchNavigatorTapAction,
  TouchPaletteTapAction,
  TouchPalmRejectionMode,
  TouchRotationSnapMode,
  TouchSingleSwipeMode,
  TouchSingleSwipeNoToolMode,
  TouchTapAction,
  TouchThreeFingerSwipeAction,
  TouchTwoFingerPinchAction,
  TouchTwoFingerRotateAction,
  TouchTwoFingerSwipeAction,
  TouchWorkflowPresetId,
} from '../types/touch';
import { useI18n } from '../i18n';

interface TouchSettingsTabProps {
  value: TouchGestureSettings;
  onChange: (next: TouchGestureSettings) => void;
  touchPanOnly?: boolean;
  onTouchPanOnlyChange?: (next: boolean) => void;
  /** Continuous Scroll — tri-state (undefined = default ON for notebooks). */
  continuousScroll?: boolean;
  onContinuousScrollChange?: (next: boolean) => void;
  /** Continuous Scroll layout arrangement (Phase 2A; notebook-mode only). */
  layoutMode?: NotebookLayoutMode;
  onLayoutModeChange?: (next: NotebookLayoutMode) => void;
  /** Center block / grid size K for grid/cross arrangements (notebook-mode only). */
  centerSize?: NotebookGridSize;
  onCenterSizeChange?: (next: NotebookGridSize) => void;
  onOpenModifierKeys: () => void;
  onShowToast: (message: string) => void;
}

const SINGLE_SWIPE_TOOL_OPTIONS: Array<{ value: TouchSingleSwipeMode; label: string }> = [
  { value: 'same-tool', label: 'Use same tool as pen' },
  { value: 'different-tool', label: 'Use different tools with fingers and pen' },
  { value: 'move-canvas', label: 'Move canvas' },
  { value: 'eyedropper', label: 'Eyedropper' },
  { value: 'rotate-canvas', label: 'Rotate Canvas' },
  { value: 'zoom-canvas', label: 'Scale canvas up/down' },
  { value: 'disable', label: 'Disable' },
];

const SINGLE_SWIPE_NO_TOOL_OPTIONS: Array<{ value: TouchSingleSwipeNoToolMode; label: string }> = [
  { value: 'move-canvas', label: 'Move canvas' },
  { value: 'eyedropper', label: 'Eyedropper' },
  { value: 'rotate-canvas', label: 'Rotate Canvas' },
  { value: 'zoom-canvas', label: 'Scale canvas up/down' },
  { value: 'disable', label: 'Disable' },
];

const FINGER_TOOL_LABELS: Partial<Record<ToolType, string>> = {
  brush: 'Brush',
  eraser: 'Eraser',
  retouch: 'Retouch (Smudge / Blur)',
  pipette: 'Eyedropper',
  liquify: 'Liquify',
  fill: 'Fill Bucket',
  'select-lasso': 'Lasso Selection',
  'select-rect': 'Rectangle Selection',
  'select-pen': 'Selection Pen',
  'select-eraser': 'Selection Eraser',
  decoration: 'Decoration',
  shape: 'Geometric Shapes',
  gradient: 'Gradient',
  pen: 'Bézier Pen',
  object: 'Object',
};

const TWO_FINGER_SWIPE_OPTIONS: Array<{ value: TouchTwoFingerSwipeAction; label: string }> = [
  { value: 'move-canvas', label: 'Move canvas' },
  { value: 'disable', label: 'Disable' },
];

const TWO_FINGER_PINCH_OPTIONS: Array<{ value: TouchTwoFingerPinchAction; label: string }> = [
  { value: 'zoom-canvas', label: 'Scale canvas up/down' },
  { value: 'disable', label: 'Disable' },
];

const TWO_FINGER_ROTATE_OPTIONS: Array<{ value: TouchTwoFingerRotateAction; label: string }> = [
  { value: 'rotate-canvas', label: 'Rotate Canvas' },
  { value: 'rotate-canvas-snap', label: 'Rotate canvas (15° snap)' },
  { value: 'disable', label: 'Disable' },
];

const CANVAS_TAP_ACTION_OPTIONS: Array<{ value: TouchTapAction; label: string }> = [
  { value: 'undo', label: 'Undo' },
  { value: 'redo', label: 'Redo' },
  { value: 'reset-display', label: 'Reset canvas display' },
  { value: 'reset-zoom', label: 'Fit to screen' },
  { value: 'zoom-100', label: 'Zoom 100%' },
  { value: 'reset-rotation', label: 'Reset canvas rotation' },
  { value: 'flip-horizontal', label: 'Flip Horizontal' },
  { value: 'flip-vertical', label: 'Flip Vertical' },
  { value: 'toggle-palettes', label: 'Show/Hide palettes' },
  { value: 'quick-palette', label: 'Quick Palette' },
  { value: 'swap-colors', label: 'Swap Primary / Secondary Color' },
  { value: 'eyedropper', label: 'Eyedropper' },
  { value: 'clear-layer', label: 'Clear Active Layer' },
  { value: 'disable', label: 'Disable' },
];

const THREE_FINGER_SWIPE_OPTIONS: Array<{ value: TouchThreeFingerSwipeAction; label: string }> = [
  { value: 'disable', label: 'Disable' },
  { value: 'brush-size', label: 'Adjust Brush Size' },
  { value: 'toggle-palettes', label: 'Show/Hide palettes' },
  { value: 'clear-layer', label: 'Clear Active Layer' },
];

const LONG_PRESS_OPTIONS: Array<{ value: TouchLongPressAction; label: string }> = [
  { value: 'eyedropper', label: 'Eyedropper' },
  { value: 'quick-palette', label: 'Quick Palette' },
  { value: 'disable', label: 'Disable' },
];

const PALETTE_TWO_FINGER_TAP_OPTIONS: Array<{ value: TouchPaletteTapAction; label: string }> = [
  { value: 'disable', label: 'Disable' },
  { value: 'undo', label: 'Undo' },
  { value: 'redo', label: 'Redo' },
  { value: 'reset-display', label: 'Reset canvas display' },
  { value: 'toggle-palettes', label: 'Show/Hide palettes' },
  { value: 'swap-colors', label: 'Swap Primary / Secondary Color' },
];

const NAVIGATOR_THREE_FINGER_TAP_OPTIONS: Array<{ value: TouchNavigatorTapAction; label: string }> = [
  { value: 'reset-display', label: 'Reset canvas display' },
  { value: 'reset-zoom', label: 'Fit to screen' },
  { value: 'zoom-100', label: 'Zoom 100%' },
  { value: 'reset-rotation', label: 'Reset canvas rotation' },
  { value: 'flip-horizontal', label: 'Flip Horizontal' },
  { value: 'undo', label: 'Undo' },
  { value: 'redo', label: 'Redo' },
  { value: 'disable', label: 'Disable' },
];

const PALM_REJECTION_OPTIONS: Array<{ value: TouchPalmRejectionMode; label: string }> = [
  { value: 'smart', label: 'Smart (Recommended)' },
  { value: 'pen-only', label: 'Pen Only' },
  { value: 'off', label: 'Off' },
];

const ROTATION_SNAP_OPTIONS: Array<{ value: TouchRotationSnapMode; label: string }> = [
  { value: 'cardinal', label: 'Cardinal angles (0° / 90° / 180° / 270°)' },
  { value: 'step-15', label: '15° steps' },
  { value: 'free', label: 'Free rotation' },
];

const WORKFLOW_PRESET_BUTTONS: Array<{ id: TouchWorkflowPresetId; label: string }> = [
  { id: 'studio-default', label: 'Studio Default' },
  { id: 'pen-only-pan', label: 'Pen-Only + 1-Finger Pan' },
  { id: 'dual-tool-eraser', label: 'Pen + Finger Eraser' },
  { id: 'dual-tool-blend', label: 'Pen + Finger Smudge' },
];

const SELECT_CLS =
  'bg-ui-input text-ui-primary text-xs px-2.5 py-1.5 rounded-ui-sm border border-ui-default cursor-pointer min-w-[215px] max-w-[270px] disabled:opacity-45 disabled:cursor-not-allowed';

export const TouchSettingsTab: React.FC<TouchSettingsTabProps> = ({
  value,
  onChange,
  touchPanOnly,
  onTouchPanOnlyChange,
  continuousScroll,
  onContinuousScrollChange,
  layoutMode,
  onLayoutModeChange,
  centerSize,
  onCenterSizeChange,
  onOpenModifierKeys,
  onShowToast,
}) => {
  const { t } = useI18n();

  const patch = (updates: Partial<TouchGestureSettings>) => {
    const merged: TouchGestureSettings = { ...value, ...updates };
    if (updates.disablePaletteOperationWithFingerOrMouse === true) {
      merged.disablePaletteOperationWithFinger = true;
    } else if (
      updates.disablePaletteOperationWithFinger === false &&
      updates.disablePaletteOperationWithFingerOrMouse === undefined
    ) {
      merged.disablePaletteOperationWithFingerOrMouse = false;
    }
    onChange(merged);
  };

  const applyPreset = (presetId: TouchWorkflowPresetId, label: string) => {
    const presetPatch = TOUCH_WORKFLOW_PRESETS[presetId];
    onChange({
      ...value,
      ...presetPatch,
    });
    onShowToast(t('Applied touch preset: {preset}', { preset: t(label) }));
  };

  const handleReset = () => {
    onChange({ ...DEFAULT_TOUCH_GESTURE_SETTINGS });
    onShowToast(t('Touch gesture settings reset to defaults'));
  };

  const gesturesDisabled = !value.enableTouchGestures;

  return (
    <div className="space-y-4" data-testid="settings-touch-tab">
      {/* Header & Quick Presets */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-xs font-medium text-ui-primary">{t('Touch Gestures')}</h3>
          <p className="text-[11px] text-ui-muted">
            {t('Configure finger drawing, single-finger navigation, multi-touch gestures, palette taps, and palm rejection')}
          </p>
        </div>
        <button
          type="button"
          data-testid="touch-settings-reset-btn"
          onClick={handleReset}
          className="flex items-center gap-1 px-2.5 py-1 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[11px] text-ui-secondary hover:text-ui-primary cursor-pointer shrink-0 transition-colors"
        >
          <RotateCcw className="w-3 h-3" />
          <span>{t('Reset')}</span>
        </button>
      </div>

      {/* Quick Workflow Presets */}
      <div className="flex flex-wrap gap-1.5" data-testid="touch-workflow-presets">
        {WORKFLOW_PRESET_BUTTONS.map((p) => (
          <button
            key={p.id}
            type="button"
            data-testid={`touch-preset-${p.id}`}
            onClick={() => applyPreset(p.id, p.label)}
            className="px-2.5 py-1 rounded-ui-sm bg-ui-header hover:bg-ui-control-hover border border-ui-subtle text-[11px] text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer"
          >
            {t(p.label)}
          </button>
        ))}
      </div>

      {/* Section 1: Canvas operation */}
      <section className="rounded-ui-md bg-ui-header border border-ui-subtle p-3.5 space-y-3">
        <div className="flex items-center justify-between border-b border-ui-subtle pb-2">
          <h4 className="text-xs font-medium text-ui-primary">{t('Canvas operation')}</h4>
        </div>

        {/* Finger Pan (Pen-Only Draw) */}
        {onTouchPanOnlyChange && (
          <label className="flex items-center gap-2.5 cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="touch-pan-only-toggle"
              checked={Boolean(touchPanOnly)}
              onChange={(e) => onTouchPanOnlyChange(e.target.checked)}
            />
            <div>
              <div className="text-xs text-ui-primary font-medium">
                {t('Finger Pan (Pen-Only Draw)')}
              </div>
              <div className="text-[10px] text-ui-muted">
                {t('Single-finger touch pans/scrolls the canvas instead of drawing. Pen and mouse continue drawing normally.')}
              </div>
            </div>
          </label>
        )}

        {/* Continuous Scroll (notebook multi-page world space) */}
        {onContinuousScrollChange && (
          <label className="flex items-center gap-2.5 cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="continuous-scroll-toggle"
              checked={Boolean(continuousScroll)}
              onChange={(e) => onContinuousScrollChange(e.target.checked)}
            />
            <div>
              <div className="text-xs text-ui-primary font-medium">{t('Continuous Scroll')}</div>
              <div className="text-[10px] text-ui-muted">
                {t('Scroll seamlessly across notebook pages in one world space. Defaults to on for notebooks; single-page canvases are unaffected.')}
              </div>
            </div>
          </label>
        )}

        {/* Continuous Scroll layout arrangement (Phase 2A; notebook-mode only) */}
        {onLayoutModeChange && (
          <div className="flex items-center justify-between gap-3 pl-5">
            <div className="min-w-0">
              <div className="text-xs text-ui-primary">{t('Notebook Layout')}</div>
              <div className="text-[10px] text-ui-muted">
                {t('How notebook pages are arranged in the world space. Notebooks only — single-page canvases are unaffected.')}
              </div>
            </div>
            <select
              data-testid="notebook-layout-mode-select"
              value={layoutMode ?? 'linear'}
              onChange={(e) => onLayoutModeChange(e.target.value as NotebookLayoutMode)}
              className={SELECT_CLS}
            >
              <option value="linear">{t('Linear')}</option>
              <option value="spread">{t('Spread')}</option>
              <option value="grid">{t('Grid')}</option>
              <option value="cross">{t('Cross')}</option>
            </select>
          </div>
        )}

        {/* Continuous Scroll center block size (Phase 2A; notebook-mode only) */}
        {onCenterSizeChange && (
          <div className="flex items-center justify-between gap-3 pl-5">
            <div className="min-w-0">
              <div className="text-xs text-ui-primary">{t('Center Block Size')}</div>
              <div className="text-[10px] text-ui-muted">
                {t('Grid/cross center block size K. 3 keeps the classic 3-page navigator strip.')}
              </div>
            </div>
            <select
              data-testid="notebook-center-size-select"
              value={centerSize ?? 3}
              onChange={(e) => onCenterSizeChange(Number(e.target.value) as NotebookGridSize)}
              className={SELECT_CLS}
            >
              <option value={1}>1</option>
              <option value={3}>3</option>
              <option value={5}>5</option>
            </select>
          </div>
        )}

        {/* Use tools with finger */}
        <label className="flex items-center gap-2.5 cursor-pointer select-none">
          <input
            type="checkbox"
            data-testid="touch-use-tools-with-finger"
            checked={value.useToolsWithFinger}
            onChange={(e) => patch({ useToolsWithFinger: e.target.checked })}
          />
          <div>
            <div className="text-xs text-ui-primary font-medium">{t('Use tools with finger')}</div>
            <div className="text-[10px] text-ui-muted">
              {t('Uncheck for pen-only drawing while using one finger to pan or navigate the canvas')}
            </div>
          </div>
        </label>

        {/* Single Swipe */}
        <div className="flex items-center justify-between gap-3 pl-5">
          <div className="min-w-0">
            <div className="text-xs text-ui-primary">{t('Single Swipe')}</div>
            <div className="text-[10px] text-ui-muted">
              {value.useToolsWithFinger
                ? t('Action when dragging a single finger across the canvas')
                : t('Single-finger canvas action while finger tools are disabled')}
            </div>
          </div>
          {value.useToolsWithFinger ? (
            <select
              data-testid="touch-single-swipe-select"
              value={value.singleSwipe}
              onChange={(e) => patch({ singleSwipe: e.target.value as TouchSingleSwipeMode })}
              className={SELECT_CLS}
            >
              {SINGLE_SWIPE_TOOL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </option>
              ))}
            </select>
          ) : (
            <select
              data-testid="touch-single-swipe-no-tool-select"
              value={value.singleSwipeNoTool}
              onChange={(e) =>
                patch({ singleSwipeNoTool: e.target.value as TouchSingleSwipeNoToolMode })
              }
              className={SELECT_CLS}
            >
              {SINGLE_SWIPE_NO_TOOL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Dedicated Finger Tool selector when using different tools with fingers and pen */}
        {value.useToolsWithFinger && value.singleSwipe === 'different-tool' && (
          <div
            data-testid="touch-finger-tool-row"
            className="flex items-center justify-between gap-3 pl-5 pt-1"
          >
            <div className="min-w-0">
              <div className="text-xs text-ui-primary">{t('Finger tool')}</div>
              <div className="text-[10px] text-ui-muted">
                {t('Tapping a tool icon in the Tool Bar with your finger also assigns it here')}
              </div>
            </div>
            <select
              data-testid="touch-finger-tool-select"
              value={value.fingerTool}
              onChange={(e) => patch({ fingerTool: e.target.value as ToolType })}
              className={SELECT_CLS}
            >
              {FINGER_ASSIGNABLE_TOOLS.map((toolId) => (
                <option key={toolId} value={toolId}>
                  {t(FINGER_TOOL_LABELS[toolId] ?? toolId)}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Info banner linking to Modifier Key Settings */}
        <div className="rounded-ui-sm bg-ui-panel border border-ui-subtle px-3 py-2 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-[11px] text-ui-muted min-w-0">
            <Info className="w-3.5 h-3.5 text-ui-accent shrink-0" />
            <span>
              {t('You can change tools assigned to touch gestures in Modifier Key Settings.')}
            </span>
          </div>
          <button
            type="button"
            data-testid="touch-open-modifier-keys-btn"
            onClick={onOpenModifierKeys}
            className="flex items-center gap-1 px-2 py-1 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-default text-[10.5px] text-ui-primary shrink-0 cursor-pointer transition-colors"
          >
            <SlidersHorizontal className="w-3 h-3" />
            <span>{t('Modifier Keys')}</span>
          </button>
        </div>

        {/* Multi-finger canvas operations */}
        <div className="space-y-2 pt-1">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-ui-primary">{t('Two-finger swipe')}</span>
            <select
              data-testid="touch-two-finger-swipe-select"
              disabled={gesturesDisabled}
              value={value.twoFingerSwipe}
              onChange={(e) =>
                patch({ twoFingerSwipe: e.target.value as TouchTwoFingerSwipeAction })
              }
              className={SELECT_CLS}
            >
              {TWO_FINGER_SWIPE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-ui-primary">{t('Two-finger pinch')}</span>
            <select
              data-testid="touch-two-finger-pinch-select"
              disabled={gesturesDisabled}
              value={value.twoFingerPinch}
              onChange={(e) =>
                patch({ twoFingerPinch: e.target.value as TouchTwoFingerPinchAction })
              }
              className={SELECT_CLS}
            >
              {TWO_FINGER_PINCH_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-ui-primary">{t('Two-finger rotation')}</span>
            <select
              data-testid="touch-two-finger-rotate-select"
              disabled={gesturesDisabled}
              value={value.twoFingerRotation}
              onChange={(e) =>
                patch({ twoFingerRotation: e.target.value as TouchTwoFingerRotateAction })
              }
              className={SELECT_CLS}
            >
              {TWO_FINGER_ROTATE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-ui-primary">{t('Two-finger tap')}</span>
            <select
              data-testid="touch-two-finger-tap-select"
              disabled={gesturesDisabled}
              value={value.twoFingerTap}
              onChange={(e) => patch({ twoFingerTap: e.target.value as TouchTapAction })}
              className={SELECT_CLS}
            >
              {CANVAS_TAP_ACTION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-ui-primary">{t('Three-finger tap')}</span>
            <select
              data-testid="touch-three-finger-tap-select"
              disabled={gesturesDisabled}
              value={value.threeFingerTap}
              onChange={(e) => patch({ threeFingerTap: e.target.value as TouchTapAction })}
              className={SELECT_CLS}
            >
              {CANVAS_TAP_ACTION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-ui-primary">{t('Four-finger tap')}</span>
            <select
              data-testid="touch-four-finger-tap-select"
              disabled={gesturesDisabled}
              value={value.fourFingerTap}
              onChange={(e) => patch({ fourFingerTap: e.target.value as TouchTapAction })}
              className={SELECT_CLS}
            >
              {CANVAS_TAP_ACTION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-ui-primary">{t('Three-finger swipe')}</span>
            <select
              data-testid="touch-three-finger-swipe-select"
              disabled={gesturesDisabled}
              value={value.threeFingerSwipe}
              onChange={(e) =>
                patch({ threeFingerSwipe: e.target.value as TouchThreeFingerSwipeAction })
              }
              className={SELECT_CLS}
            >
              {THREE_FINGER_SWIPE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-3 pt-1.5 border-t border-ui-subtle">
            <span className="text-xs text-ui-primary">{t('Touch and hold (Long press)')}</span>
            <select
              data-testid="touch-long-press-select"
              value={value.longPressAction}
              onChange={(e) =>
                patch({ longPressAction: e.target.value as TouchLongPressAction })
              }
              className={SELECT_CLS}
            >
              {LONG_PRESS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.label)}
                </option>
              ))}
            </select>
          </div>

          {value.longPressAction !== 'disable' && (
            <div className="flex items-center justify-between gap-3 pl-5">
              <span className="text-[11px] text-ui-muted">{t('Long-press delay')}</span>
              <div className="flex items-center gap-2.5 min-w-[215px]">
                <input
                  type="range"
                  data-testid="touch-long-press-delay-slider"
                  min={TOUCH_LONG_PRESS_MIN_MS}
                  max={TOUCH_LONG_PRESS_MAX_MS}
                  step={25}
                  value={value.longPressDelayMs}
                  onChange={(e) => patch({ longPressDelayMs: Number(e.target.value) })}
                  className="flex-1"
                />
                <span className="font-ui-mono tabular-nums text-[11px] text-ui-secondary w-14 text-right">
                  {value.longPressDelayMs} ms
                </span>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Section 2: Palette */}
      <section className="rounded-ui-md bg-ui-header border border-ui-subtle p-3.5 space-y-2.5">
        <div className="border-b border-ui-subtle pb-2">
          <h4 className="text-xs font-medium text-ui-primary">{t('Palette')}</h4>
        </div>

        <div className="flex items-center justify-between gap-3">
          <span className="text-xs text-ui-primary">{t('Two-finger tap')}</span>
          <select
            data-testid="touch-palette-two-finger-tap-select"
            disabled={gesturesDisabled}
            value={value.paletteTwoFingerTap}
            onChange={(e) =>
              patch({ paletteTwoFingerTap: e.target.value as TouchPaletteTapAction })
            }
            className={SELECT_CLS}
          >
            {PALETTE_TWO_FINGER_TAP_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.label)}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center justify-between gap-3">
          <span className="text-xs text-ui-primary">{t('Three-finger tap the navigator')}</span>
          <select
            data-testid="touch-navigator-three-finger-tap-select"
            disabled={gesturesDisabled}
            value={value.navigatorThreeFingerTap}
            onChange={(e) =>
              patch({ navigatorThreeFingerTap: e.target.value as TouchNavigatorTapAction })
            }
            className={SELECT_CLS}
          >
            {NAVIGATOR_THREE_FINGER_TAP_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.label)}
              </option>
            ))}
          </select>
        </div>
      </section>

      {/* Section 3: Limit touch operation */}
      <section className="rounded-ui-md bg-ui-header border border-ui-subtle p-3.5 space-y-2.5">
        <div className="border-b border-ui-subtle pb-2">
          <h4 className="text-xs font-medium text-ui-primary">{t('Limit touch operation')}</h4>
        </div>

        <label className="flex items-start gap-2.5 cursor-pointer select-none">
          <input
            type="checkbox"
            data-testid="touch-disable-palette-finger"
            className="mt-0.5"
            checked={
              value.disablePaletteOperationWithFinger ||
              value.disablePaletteOperationWithFingerOrMouse
            }
            onChange={(e) =>
              patch({ disablePaletteOperationWithFinger: e.target.checked })
            }
          />
          <div>
            <div className="text-xs text-ui-primary">
              {t('Disable palette operation with finger')}
            </div>
            <div className="text-[10px] text-ui-muted">
              {t('Prevents accidental palm or finger taps on docked and floating palettes while keeping stylus and mouse active')}
            </div>
          </div>
        </label>

        <label className="flex items-start gap-2.5 cursor-pointer select-none">
          <input
            type="checkbox"
            data-testid="touch-disable-palette-finger-or-mouse"
            className="mt-0.5"
            checked={value.disablePaletteOperationWithFingerOrMouse}
            onChange={(e) =>
              patch({ disablePaletteOperationWithFingerOrMouse: e.target.checked })
            }
          />
          <div>
            <div className="text-xs text-ui-primary">
              {t('Disable palette operation with finger or mouse')}
            </div>
            <div className="text-[10px] text-ui-muted">
              {t('Restricts docked and floating palettes to stylus input only. Top menus and Preferences dialogs remain accessible.')}
            </div>
          </div>
        </label>

        {value.disablePaletteOperationWithFingerOrMouse && (
          <div className="rounded-ui-sm bg-ui-warning/10 border border-ui-warning/35 px-2.5 py-1.5 flex items-center gap-2 text-[10.5px] text-ui-warning">
            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
            <span>
              {t('Stylus-only palette mode is active. Use the top menu bar or Preferences to re-enable mouse/finger palette input.')}
            </span>
          </div>
        )}
      </section>

      {/* Section 4: Touch gesture settings & Palm rejection */}
      <section className="rounded-ui-md bg-ui-header border border-ui-subtle p-3.5 space-y-3">
        <div className="border-b border-ui-subtle pb-2">
          <h4 className="text-xs font-medium text-ui-primary">{t('Touch gesture settings')}</h4>
        </div>

        <label className="flex items-center justify-between cursor-pointer select-none">
          <div>
            <div className="text-xs text-ui-primary">{t('Enable touch gestures')}</div>
            <div className="text-[10px] text-ui-muted">
              {t('Master switch for all multi-finger canvas, palette, and navigator gestures')}
            </div>
          </div>
          <input
            type="checkbox"
            data-testid="touch-enable-gestures"
            checked={value.enableTouchGestures}
            onChange={(e) => patch({ enableTouchGestures: e.target.checked })}
          />
        </label>

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-xs text-ui-primary">{t('Palm rejection')}</div>
            <div className="text-[10px] text-ui-muted">
              {t('Blocks accidental palm contact while drawing with a stylus')}
            </div>
          </div>
          <select
            data-testid="touch-palm-rejection-select"
            value={value.palmRejection}
            onChange={(e) => patch({ palmRejection: e.target.value as TouchPalmRejectionMode })}
            className={SELECT_CLS}
          >
            {PALM_REJECTION_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.label)}
              </option>
            ))}
          </select>
        </div>

        {value.palmRejection === 'smart' && (
          <div className="flex items-center justify-between gap-3 pl-5">
            <span className="text-[11px] text-ui-muted">{t('Stylus proximity guard')}</span>
            <div className="flex items-center gap-2.5 min-w-[215px]">
              <input
                type="range"
                data-testid="touch-pen-proximity-slider"
                min={TOUCH_PEN_PROXIMITY_MIN_MS}
                max={TOUCH_PEN_PROXIMITY_MAX_MS}
                step={250}
                value={value.penProximityGuardMs}
                onChange={(e) => patch({ penProximityGuardMs: Number(e.target.value) })}
                className="flex-1"
              />
              <span className="font-ui-mono tabular-nums text-[11px] text-ui-secondary w-14 text-right">
                {(value.penProximityGuardMs / 1000).toFixed(2).replace(/\.?0+$/, '')} s
              </span>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-xs text-ui-primary">{t('Two-finger rotation snapping')}</div>
            <div className="text-[10px] text-ui-muted">
              {t('Magnetic angle detents when rotating canvas with two fingers')}
            </div>
          </div>
          <select
            data-testid="touch-rotation-snap-select"
            disabled={gesturesDisabled || value.twoFingerRotation === 'disable'}
            value={value.rotationSnapMode}
            onChange={(e) => patch({ rotationSnapMode: e.target.value as TouchRotationSnapMode })}
            className={SELECT_CLS}
          >
            {ROTATION_SNAP_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.label)}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-xs text-ui-primary">{t('Rotation lock threshold')}</div>
            <div className="text-[10px] text-ui-muted">
              {t('Minimum twist angle before two-finger rotation unlocks during pinch-zoom')}
            </div>
          </div>
          <div className="flex items-center gap-2.5 min-w-[215px]">
            <input
              type="range"
              data-testid="touch-rotation-threshold-slider"
              disabled={gesturesDisabled || value.twoFingerRotation === 'disable'}
              min={TOUCH_ROTATION_THRESHOLD_MIN_DEG}
              max={TOUCH_ROTATION_THRESHOLD_MAX_DEG}
              step={1}
              value={value.rotationEngageThresholdDeg}
              onChange={(e) => patch({ rotationEngageThresholdDeg: Number(e.target.value) })}
              className="flex-1"
            />
            <span className="font-ui-mono tabular-nums text-[11px] text-ui-secondary w-10 text-right">
              {value.rotationEngageThresholdDeg}°
            </span>
          </div>
        </div>

        <label className="flex items-center justify-between cursor-pointer select-none pt-1 border-t border-ui-subtle">
          <div>
            <div className="text-xs text-ui-primary">{t('Quick pinch-in to fit canvas')}</div>
            <div className="text-[10px] text-ui-muted">
              {t('Quickly pinch two fingers inward to snap the canvas to fit the viewport')}
            </div>
          </div>
          <input
            type="checkbox"
            data-testid="touch-quick-pinch-fit"
            disabled={gesturesDisabled || value.twoFingerPinch === 'disable'}
            checked={value.quickPinchFit}
            onChange={(e) => patch({ quickPinchFit: e.target.checked })}
          />
        </label>

        <label className="flex items-center justify-between cursor-pointer select-none">
          <span className="text-xs text-ui-primary">{t('Show touch gesture feedback toasts')}</span>
          <input
            type="checkbox"
            data-testid="touch-show-toasts"
            checked={value.showGestureToasts}
            onChange={(e) => patch({ showGestureToasts: e.target.checked })}
          />
        </label>
      </section>
    </div>
  );
};
