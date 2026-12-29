import type {
  TouchGestureSettings,
  TouchNavigatorTapAction,
  TouchPaletteTapAction,
  TouchTapAction,
} from '../types/touch';
import { usesFillBrush } from '../types/editor';
import { shortcutManager } from './shortcutManager';
import { dispatchActionToast } from './nativeEngineBridge';
import { toolStoreActions, useToolStore, workspaceStoreActions } from '../stores';
import { t } from '../i18n';

export type AnyTouchAction =
  | TouchTapAction
  | TouchPaletteTapAction
  | TouchNavigatorTapAction;

export interface TouchActionExecutionContext {
  onUndo?: () => void;
  onRedo?: () => void;
  onResetZoom?: () => void;
  onZoomActualSize?: () => void;
  onResetRotation?: () => void;
  onResetViewFlip?: () => void;
  onFlipHorizontal?: () => void;
  onFlipVertical?: () => void;
  onClearLayer?: () => void;
  onOpenQuickPalette?: (clientX?: number, clientY?: number) => void;
  clientX?: number;
  clientY?: number;
  showToasts?: boolean;
}

/**
 * Executes a configured touch gesture action consistently across canvas, palette, and navigator
 * gestures, emitting subtle studio HUD feedback when `showToasts` is enabled.
 */
export function executeTouchGestureAction(
  action: AnyTouchAction,
  ctx: TouchActionExecutionContext = {}
): boolean {
  const showToast = ctx.showToasts !== false;
  switch (action) {
    case 'disable':
      return false;
    case 'undo':
      if (ctx.onUndo) ctx.onUndo();
      else shortcutManager.executeCommand('edit.undo');
      if (showToast) dispatchActionToast(t('Undo'), 'history');
      return true;
    case 'redo':
      if (ctx.onRedo) ctx.onRedo();
      else shortcutManager.executeCommand('edit.redo');
      if (showToast) dispatchActionToast(t('Redo'), 'history');
      return true;
    case 'reset-display':
      if (ctx.onResetViewFlip) ctx.onResetViewFlip();
      if (ctx.onResetRotation) ctx.onResetRotation();
      else shortcutManager.executeCommand('view.resetRotation');
      if (ctx.onResetZoom) ctx.onResetZoom();
      else shortcutManager.executeCommand('view.resetZoom');
      if (showToast) dispatchActionToast(t('Canvas Display Reset'), 'nav');
      return true;
    case 'reset-zoom':
      if (ctx.onResetZoom) ctx.onResetZoom();
      else shortcutManager.executeCommand('view.resetZoom');
      return true;
    case 'zoom-100':
      if (ctx.onZoomActualSize) ctx.onZoomActualSize();
      else shortcutManager.executeCommand('view.zoomActualSize');
      return true;
    case 'reset-rotation':
      if (ctx.onResetRotation) ctx.onResetRotation();
      else shortcutManager.executeCommand('view.resetRotation');
      return true;
    case 'flip-horizontal':
      if (ctx.onFlipHorizontal) ctx.onFlipHorizontal();
      else shortcutManager.executeCommand('view.flipHorizontal');
      if (showToast) dispatchActionToast(t('Flip Horizontal'), 'nav');
      return true;
    case 'flip-vertical':
      if (ctx.onFlipVertical) ctx.onFlipVertical();
      else shortcutManager.executeCommand('view.flipVertical');
      if (showToast) dispatchActionToast(t('Flip Vertical'), 'nav');
      return true;
    case 'toggle-palettes':
      workspaceStoreActions.togglePalettesHidden();
      if (showToast) {
        dispatchActionToast(t('Toggle Palettes'), 'nav');
      }
      return true;
    case 'quick-palette':
      if (ctx.onOpenQuickPalette) {
        ctx.onOpenQuickPalette(ctx.clientX, ctx.clientY);
        return true;
      }
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent('ink:touch-open-quick-palette', {
            detail: { clientX: ctx.clientX, clientY: ctx.clientY },
          })
        );
        return true;
      }
      return false;
    case 'swap-colors':
      toolStoreActions.swapColors();
      if (showToast) dispatchActionToast(t('Swap Colors'), 'tool');
      return true;
    case 'eyedropper':
      toolStoreActions.selectTool('pipette');
      if (showToast) dispatchActionToast(t('Eyedropper'), 'tool');
      return true;
    case 'clear-layer':
      if (ctx.onClearLayer) {
        ctx.onClearLayer();
      } else if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('ink:touch-clear-layer'));
      }
      if (showToast) dispatchActionToast(t('Clear Layer'), 'history');
      return true;
    default:
      return false;
  }
}

/**
 * Smoothly adjusts active brush / liquify / retouch / shape / pen size from a 3-finger horizontal
 * swipe delta in CSS pixels.
 */
export function applyTouchBrushSizeScrub(startSize: number, totalDeltaX: number): number {
  const safeStart = Math.max(1, Number.isFinite(startSize) ? startSize : 12);
  // Exponential feel so both tiny pens (2px) and wide brushes (300px) scrub smoothly
  const factor = Math.exp(totalDeltaX * 0.0085);
  const toolState = useToolStore.getState();

  if (toolState.tool === 'liquify') {
    const next = Math.max(4, Math.min(500, Math.round(safeStart * factor)));
    toolStoreActions.updateLiquifySettings({ size: next });
    return next;
  }
  if (toolState.tool === 'retouch') {
    const next = Math.max(2, Math.min(300, Math.round(safeStart * factor)));
    toolStoreActions.updateRetouchSettings({ size: next });
    return next;
  }
  if (usesFillBrush(toolState.tool, toolState.fillSettings)) {
    const next = Math.max(2, Math.min(300, Math.round(safeStart * factor)));
    toolStoreActions.updateFillSettings({ brushSize: next });
    return next;
  }
  if (toolState.tool === 'shape') {
    const next = Math.max(1, Math.min(120, Math.round(safeStart * factor)));
    toolStoreActions.updateShapeSettings({ strokeWidth: next });
    return next;
  }
  if (toolState.tool === 'pen') {
    const next = Math.max(1, Math.min(100, Math.round(safeStart * factor)));
    toolStoreActions.updatePenSettings({ strokeWidth: next });
    return next;
  }
  const next = Math.max(1, Math.min(1000, Math.round(safeStart * factor * 10) / 10));
  toolStoreActions.updateBrushSettings({ size: next });
  return next;
}

export function getActiveTouchScrubBaseSize(): number {
  const toolState = useToolStore.getState();
  if (toolState.tool === 'liquify') return toolState.liquifySettings.size;
  if (toolState.tool === 'retouch') return toolState.retouchSettings.size;
  if (usesFillBrush(toolState.tool, toolState.fillSettings)) {
    return toolState.fillSettings.brushSize ?? 24;
  }
  if (toolState.tool === 'shape') return toolState.shapeSettings.strokeWidth;
  if (toolState.tool === 'pen') return toolState.penSettings.strokeWidth;
  return toolState.brushSettings.size;
}

function getAttr(el: Element, name: string): string | null {
  return typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
}

function walkAncestors(target: EventTarget | null): Element[] {
  const chain: Element[] = [];
  let cur: unknown = target;
  while (cur && typeof cur === 'object') {
    if ((cur as Node).nodeType === 1) {
      chain.push(cur as Element);
    }
    cur = (cur as Node).parentNode ?? null;
  }
  return chain;
}

/**
 * Returns `true` when `target` is inside the Navigator panel.
 */
export function isNavigatorElement(target: EventTarget | null): boolean {
  const chain = walkAncestors(target);
  for (let i = 0; i < chain.length; i++) {
    if (getAttr(chain[i], 'data-testid') === 'navigator-panel') {
      return true;
    }
  }
  return false;
}

/**
 * Returns `true` when `target` belongs to a docked or floating studio palette (Layers, Color,
 * Tools, Sub Tools, Tool Property, Navigator, Floating Brush Pill, Quick Brush Panel, Focus HUD,
 * etc.). Explicitly excludes dialogs/modals, the top Header menu bar, and the canvas viewport so
 * `disablePaletteOperationWithFingerOrMouse` can NEVER lock the user out of Preferences or menus.
 */
export function isPaletteElement(target: EventTarget | null): boolean {
  const chain = walkAncestors(target);
  if (chain.length === 0) return false;

  // Never treat modals, application menus, top header bar, or canvas interaction surface as palettes
  for (let i = 0; i < chain.length; i++) {
    const el = chain[i];
    const role = getAttr(el, 'role');
    if (
      role === 'dialog' ||
      role === 'menubar' ||
      role === 'menu' ||
      getAttr(el, 'aria-modal') === 'true' ||
      getAttr(el, 'data-chrome-bar') === 'header' ||
      getAttr(el, 'data-testid') === 'canvas-interaction-surface' ||
      getAttr(el, 'data-testid') === 'settings-modal-dialog'
    ) {
      return false;
    }
  }

  for (let i = 0; i < chain.length; i++) {
    const el = chain[i];
    const tid = getAttr(el, 'data-testid') ?? '';
    if (
      getAttr(el, 'data-dock-side') !== null ||
      getAttr(el, 'data-chrome-floating') === 'true' ||
      getAttr(el, 'data-palette-chrome') === 'true' ||
      tid === 'floating-brush-pill' ||
      tid === 'quick-brush-panel' ||
      tid === 'navigator-panel' ||
      tid === 'tool-options-bar' ||
      tid.startsWith('dock-column-') ||
      tid.startsWith('dock-group-') ||
      tid.startsWith('dock-popover-') ||
      tid.startsWith('floating-panel-') ||
      tid.startsWith('focus-')
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Evaluates whether a pointer input of `pointerType` on `target` should be blocked by the
 * user's "Limit touch operation" palette settings.
 */
export function shouldBlockPalettePointerInput(
  pointerType: string,
  target: EventTarget | null,
  settings: Pick<
    TouchGestureSettings,
    'disablePaletteOperationWithFinger' | 'disablePaletteOperationWithFingerOrMouse'
  >
): boolean {
  if (!settings.disablePaletteOperationWithFinger && !settings.disablePaletteOperationWithFingerOrMouse) {
    return false;
  }
  if (pointerType === 'pen') return false;
  if (!isPaletteElement(target)) return false;
  if (settings.disablePaletteOperationWithFingerOrMouse) {
    return pointerType === 'touch' || pointerType === 'mouse' || pointerType === '';
  }
  return pointerType === 'touch';
}
