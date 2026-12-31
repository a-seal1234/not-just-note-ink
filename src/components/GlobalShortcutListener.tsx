import React, { useEffect, useRef } from 'react';
import {
  AnimationTimeline,
  CanvasDimensions,
  CanvasSelection,
  LayerItem,
  ToolType,
  TransformMode,
  TransformSession,
  isBrushLikeTool,
  usesFillBrush,
} from '../types/editor';
import { ModifierAction } from '../types/settings';
import { createDefaultAnimationTimeline } from '../utils/animationEngine';
import { createDefaultPerspectiveRuler } from '../utils/perspectiveMath';
import {
  flushPendingBrushSettingsSave,
  stepBrushSizePreset,
} from '../utils/brushPresetManager';
import { filterDroppedImageFiles } from '../utils/fileDropImport';
import {
  describeBrushPackImport,
  importBrushFile,
  importBrushPack,
  isBrushPackFileName,
  isSupportedBrushFileName,
} from '../utils/inkbBrushFormat';
import { TonalCorrectionType } from '../utils/toolConfigs';
import { toggleCanvasGrid } from '../utils/canvasGrid';
import { projectManager } from '../services/projectManager';
import {
  SPRING_LOADED_HOLD_MS,
  SpringLoadedSubToolController,
  SpringLoadedToolController,
  KeyboardEventLike,
  DOCK_PANEL_COMMAND_PREFIX,
  DOCK_PANEL_SHORTCUT_COMMANDS,
  buildSubToolShortcutCommands,
  getEffectiveModifierKeysForTool,
  isModifierSlotReservedByTool,
  parseDockPanelCommandId,
  shortcutManager,
} from '../utils/shortcutManager';
import { DOCK_PANEL_META } from '../types/workspace';
import {
  CUSTOM_BRUSHES_CHANGED_EVENT,
  getCachedCustomBrushes,
  loadCustomBrushes,
} from '../utils/brushStorage';
import {
  activateSubToolGroup,
  activateSubToolPreset,
  stepMainTool,
  stepSubTool,
  stepSubToolGroup,
} from '../utils/subToolNavigation';
import {
  subscribeNativeOsHotkeys,
  syncNativeOsHotkeys,
} from '../utils/nativeOsHotkeys';
import {
  documentStoreActions,
  selectIsAnyModalOpen,
  toolStoreActions,
  uiStoreActions,
  useStudio3DStore,
  useSubToolGroupStore,
  selectActiveSubToolPresetId,
  useToolStore,
  useUiStore,
  workspaceStoreActions,
} from '../stores';
import { TextPlacementSession } from '../hooks/drawing/useShapeAndFillTools';
import { isImeComposing, t, td } from '../i18n';

export interface GlobalShortcutListenerProps {
  hasOpenDocument: boolean;
  dimensions: CanvasDimensions;
  layers: LayerItem[];
  activeLayer: LayerItem | undefined;
  activeLayerId: string;
  selection: CanvasSelection | null;
  transformSession: TransformSession | null;
  textSession: TextPlacementSession | null;
  activeAnimationTimeline: AnimationTimeline | null;
  isSpaceDown: boolean;
  isHostModalOpen: boolean;
  isDrawingRef: React.MutableRefObject<boolean>;
  isSelectionPenDrawingRef: React.MutableRefObject<boolean>;
  isPipetteSamplingRef: React.MutableRefObject<boolean>;
  handleUndo: () => void;
  redo: () => void;
  handleAddLayer: (type?: 'raster' | 'folder') => void;
  handleTriggerOpenFile: () => void;
  handleSave: () => void;
  handleSaveAs: () => void;
  handleSaveIncremental?: () => void;
  duplicateLayer: (layerId: string) => void;
  handleCutSelection: () => void;
  handleCopySelection: () => void;
  handleCopySelectedLayer: () => void;
  handlePasteSelectedLayer: () => void;
  handleMoveSelectionToNewLayer: () => void;
  handleCopySelectionToNewLayer: () => void;
  handleGroupSelectedLayers: () => void;
  handleStartTransform: (initialMode?: TransformMode) => void;
  setTransformSession?: React.Dispatch<React.SetStateAction<TransformSession | null>>;
  handleSelectAll: () => void;
  handleDeselect: () => void;
  handleInvertSelection: () => void;
  handleApplyReverseGradient: () => void;
  handleOpenTonalModal: (type: TonalCorrectionType) => void;
  handleUpdateAnimationTimeline: (timeline: AnimationTimeline | null) => void;
  handleAddAnimationCel: (frameIndex: number) => void;
  zoomIn?: () => void;
  zoomOut?: () => void;
  resetZoomAndCenter?: () => void;
  resetZoomTo100?: () => void;
  resetRotation?: () => void;
  toggleFlipHorizontal: () => void;
  toggleFlipVertical: () => void;
  handleClearSelection: () => void;
  handleClearActiveLayer?: () => void;
  handleDeleteSelectedLayer: () => void;
  handleDeleteSelectedLayers?: () => void;
  handleCancelTransform: () => void;
  handleCancelText: () => void;
  handleApplyTransform: () => void;
  handleProcessFile: (file: File) => void;
  showToast: (msg: string) => void;
  handleMergeDown?: () => void;
  handleMergeVisibleToNewLayer?: () => void | Promise<void>;
  handleSelectAdjacentLayer?: (direction: 'up' | 'down') => void;
  handleMoveActiveLayer?: (direction: 'up' | 'down') => void;
  handleToggleActiveLayerProperty?: (prop: 'clipping' | 'alphaLock' | 'lock' | 'visibility') => void;
  handleSelectLayerPixels?: (layerId?: string) => void;
  handleQuickTransformLayer?: (
    op: 'flip-h' | 'flip-v' | 'rotate-cw' | 'rotate-ccw' | 'rotate-180'
  ) => void;
  handleFillSelectionColor?: () => void;
  handleCropToSelection?: () => void;
  rotateViewBy?: (deltaDeg: number) => void;
}

const TRANSFORM_ALLOWED_SHORTCUT_IDS = new Set<string>([
  'edit.undo',
  'view.zoomIn',
  'view.zoomOut',
  'view.resetZoom',
  'view.zoomActualSize',
  'view.resetRotation',
  'view.rotateLeft',
  'view.rotateRight',
  'view.flipHorizontal',
  'view.flipVertical',
]);

const NON_REPEATABLE_COMMANDS = new Set<string>([
  'color.swap',
  'color.reset',
  'color.transparent',
  'view.flipHorizontal',
  'view.flipVertical',
  'view.valueCheck',
  'view.navigatorValueMode',
  'view.togglePalettes',
  'view.toggleQuickBrushPanel',
  'view.toggleLeftPanel',
  'view.softProof',
  'view.gamutWarning',
  'view.straightRuler',
  'view.perspectiveRuler',
  'view.perspectiveSnap',
  'view.zoomActualSize',
  'view.grid',
  'page.previous',
  'page.next',
  'layer.toggleClipping',
  'layer.toggleAlphaLock',
  'layer.toggleLock',
  'layer.toggleVisibility',
  'layer.selectPixels',
  'layer.mergeDown',
  'layer.mergeVisibleToNew',
  'edit.flipLayerHorizontal',
  'edit.flipLayerVertical',
  'edit.rotateLayerCw',
  'edit.rotateLayerCcw',
  'edit.fill',
  'edit.cropToSelection',
  'anim.toggleTimeline',
  'app.searchCommands',
  'app.preferences',
  'file.new',
  'file.open',
  'file.save',
  'file.saveIncremental',
  'file.saveAs',
]);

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

export function isEditableTarget(target: EventTarget | null, e?: KeyboardEvent): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'SELECT') {
    // Allow Ctrl/Cmd shortcuts (such as Ctrl+Z Undo / Ctrl+Y Redo / Ctrl+S Save) even when a <select> dropdown retains focus
    if (e && (e.ctrlKey || e.metaKey)) return false;
    return true;
  }
  if (tag === 'INPUT') {
    const inputType = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  return false;
}

function modifierActionToTempTool(action: ModifierAction): ToolType | null {
  if (action === 'eyedropper') return 'pipette';
  if (action === 'temp-eraser') return 'eraser';
  return null;
}

/**
 * Headless listener for global hotkeys (via centralized ShortcutManager),
 * spring-loaded temporary tool holds (> 250ms), remappable modifier-key temporary tools,
 * drag-and-drop file import, and beforeunload brush settings persistence.
 */
export const GlobalShortcutListener: React.FC<GlobalShortcutListenerProps> = React.memo(
  (props) => {
    const propsRef = useRef(props);
    propsRef.current = props;

    const springControllerRef = useRef(new SpringLoadedToolController(SPRING_LOADED_HOLD_MS));
    const subToolSpringControllerRef = useRef(
      new SpringLoadedSubToolController(SPRING_LOADED_HOLD_MS)
    );
    const activeModHoldRef = useRef<{
      modKey: 'Alt' | 'Control' | 'Shift';
      prevTool: ToolType;
      tempTool: ToolType;
    } | null>(null);

    const shortcuts = useUiStore((s) => s.appSettings.shortcuts);
    const customSubToolGroups = useSubToolGroupStore((s) => s.groups);

    // Sync dynamic subtool / custom group shortcut commands & native Windows OS-key bindings
    useEffect(() => {
      let active = true;
      const syncDynamicAndNative = () => {
        if (!active) return;
        const dynamicCommands = buildSubToolShortcutCommands(
          getCachedCustomBrushes(),
          useSubToolGroupStore.getState().groups
        );
        shortcutManager.setDynamicCommands(dynamicCommands);
        const currentShortcuts = useUiStore.getState().appSettings.shortcuts;
        shortcutManager.setOverrides(currentShortcuts);
        syncNativeOsHotkeys(shortcutManager.getCommands(), currentShortcuts);
      };

      syncDynamicAndNative();
      void loadCustomBrushes().then(syncDynamicAndNative);

      window.addEventListener(CUSTOM_BRUSHES_CHANGED_EVENT, syncDynamicAndNative);
      return () => {
        active = false;
        window.removeEventListener(CUSTOM_BRUSHES_CHANGED_EVENT, syncDynamicAndNative);
      };
    }, [shortcuts, customSubToolGroups]);

    // Flush debounced brush settings on window close/unmount
    useEffect(() => {
      const handleBeforeUnload = () => flushPendingBrushSettingsSave();
      window.addEventListener('beforeunload', handleBeforeUnload);
      return () => {
        flushPendingBrushSettingsSave();
        window.removeEventListener('beforeunload', handleBeforeUnload);
      };
    }, []);

    // Register centralized command handlers once (reads propsRef imperatively)
    useEffect(() => {
      const restoreActiveModTool = () => {
        const mod = activeModHoldRef.current;
        if (!mod) return;
        activeModHoldRef.current = null;
        propsRef.current.isPipetteSamplingRef.current = false;
        toolStoreActions.setQuickModifiers({ isAltActive: false });
        toolStoreActions.setToolRaw(mod.prevTool);
      };

      const stepBrush = (dir: -1 | 1) => {
        const toolState = useToolStore.getState();
        if (toolState.tool === 'liquify') {
          const nextSize = Math.max(
            4,
            Math.min(500, Math.round(stepBrushSizePreset(toolState.liquifySettings.size, dir)))
          );
          toolStoreActions.updateLiquifySettings({ size: nextSize });
        } else if (toolState.tool === 'retouch') {
          const nextSize = Math.max(
            2,
            Math.min(300, Math.round(stepBrushSizePreset(toolState.retouchSettings.size, dir)))
          );
          toolStoreActions.updateRetouchSettings({ size: nextSize });
        } else if (usesFillBrush(toolState.tool, toolState.fillSettings)) {
          const nextSize = Math.max(
            2,
            Math.min(
              300,
              Math.round(stepBrushSizePreset(toolState.fillSettings.brushSize ?? 24, dir))
            )
          );
          toolStoreActions.updateFillSettings({ brushSize: nextSize });
        } else if (toolState.tool === 'shape') {
          const nextWidth = Math.max(
            1,
            Math.min(120, Math.round(stepBrushSizePreset(toolState.shapeSettings.strokeWidth, dir)))
          );
          toolStoreActions.updateShapeSettings({ strokeWidth: nextWidth });
        } else if (toolState.tool === 'pen') {
          const nextWidth = Math.max(
            1,
            Math.min(100, Math.round(stepBrushSizePreset(toolState.penSettings.strokeWidth, dir)))
          );
          toolStoreActions.updatePenSettings({ strokeWidth: nextWidth });
        } else {
          const nextSize = stepBrushSizePreset(toolState.brushSettings.size, dir);
          toolStoreActions.updateBrushSettings({ size: nextSize });
        }
      };

      shortcutManager.registerHandlers({
        // Menu / File / App
        'file.new': () => uiStoreActions.setNewCanvasModalOpen(true),
        'file.open': () => propsRef.current.handleTriggerOpenFile(),
        'file.save': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleSave();
        },
        'file.saveIncremental': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleSaveIncremental?.();
        },
        'file.saveAs': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleSaveAs();
        },
        'app.searchCommands': () => uiStoreActions.toggleSearchCommands(),
        'app.preferences': () => uiStoreActions.setSettingsModalOpen(true),
        'app.touchSettings': () => uiStoreActions.setSettingsModalOpen(true, 'touch'),
        'touch.toggleFingerTools': () => {
          const enabled = uiStoreActions.toggleUseToolsWithFinger();
          propsRef.current.showToast(
            enabled ? t('Use tools with finger: ON') : t('Use tools with finger: OFF')
          );
        },
        'view.togglePalettes': () => {
          if (!propsRef.current.textSession) workspaceStoreActions.togglePalettesHidden();
        },
        'view.toggleQuickBrushPanel': () => {
          if (!propsRef.current.textSession) {
            const visible = workspaceStoreActions.toggleQuickBrushPanelVisible();
            propsRef.current.showToast(
              visible ? t('Quick Brush Panel: Shown') : t('Quick Brush Panel: Hidden')
            );
          }
        },
        'view.toggleLeftPanel': () => {
          if (!propsRef.current.textSession) uiStoreActions.toggleLeftPanelHidden();
        },
        'view.softProof': () => {
          if (propsRef.current.hasOpenDocument) documentStoreActions.toggleSoftProof();
        },
        'view.gamutWarning': () => {
          if (propsRef.current.hasOpenDocument) documentStoreActions.toggleGamutWarning();
        },
        'view.valueCheck': () => {
          if (!propsRef.current.hasOpenDocument) return;
          const enabled = documentStoreActions.toggleValueCheck();
          propsRef.current.showToast(
            enabled ? t('Value Check (Live B/W): ON') : t('Value Check (Live B/W): OFF')
          );
        },
        'view.navigatorValueMode': () => {
          if (!propsRef.current.hasOpenDocument) return;
          const nextMode = workspaceStoreActions.cycleNavigatorPreviewMode();
          const label =
            nextMode === 'bw'
              ? t('Live B/W Tone')
              : nextMode === 'split'
              ? t('Split View (Color | B/W)')
              : t('Color');
          propsRef.current.showToast(t('Navigator Preview: {mode}', { mode: label }));
        },
        'anim.toggleTimeline': () => {
          const p = propsRef.current;
          if (!p.hasOpenDocument) return;
          if (p.activeAnimationTimeline) {
            p.handleUpdateAnimationTimeline(null);
          } else {
            p.handleUpdateAnimationTimeline(createDefaultAnimationTimeline(p.layers));
          }
        },
        'anim.addCel': () => {
          const p = propsRef.current;
          if (!p.hasOpenDocument || !p.activeAnimationTimeline) return;
          restoreActiveModTool();
          p.handleAddAnimationCel(p.activeAnimationTimeline.currentFrame);
        },

        // Edit
        'edit.undo': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleUndo();
        },
        'edit.redo': () => {
          const p = propsRef.current;
          if (!p.hasOpenDocument || p.transformSession?.active) return;
          p.redo();
        },
        'edit.cut': () => {
          const p = propsRef.current;
          if (!p.hasOpenDocument) return;
          if (p.selection) {
            p.handleCutSelection();
          } else {
            p.handleCopySelectedLayer();
          }
        },
        'edit.copy': () => {
          const p = propsRef.current;
          if (!p.hasOpenDocument) return;
          if (p.selection) {
            p.handleCopySelection();
          } else {
            p.handleCopySelectedLayer();
          }
        },
        'edit.paste': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handlePasteSelectedLayer();
        },
        'edit.moveSelectionToNewLayer': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && p.selection) p.handleMoveSelectionToNewLayer();
        },
        'edit.delete': () => {
          const p = propsRef.current;
          if (!p.hasOpenDocument) return;
          // Active TransformOverlay owns Delete/Backspace (with native Rust GPU sync)
          if (p.transformSession?.active) return;
          if (p.selection) p.handleClearSelection();
          else p.handleClearActiveLayer?.();
        },
        'edit.transform': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleStartTransform('affine');
        },
        'edit.puppetWarp': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleStartTransform('puppet');
        },
        'edit.cageTransform': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleStartTransform('cage');
        },
        'edit.selectAll': () => {
          if (!propsRef.current.hasOpenDocument) return;
          const toolState = useToolStore.getState();
          if (
            toolState.tool === 'gradient' &&
            toolState.gradientSettings.type === 'mesh' &&
            toolState.activeGradientMesh
          ) {
            toolStoreActions.selectAllActiveGradientMeshNodes();
            return;
          }
          propsRef.current.handleSelectAll();
        },
        'edit.deselect': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleDeselect();
        },
        'edit.invertSelection': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleInvertSelection();
        },
        'edit.invertColors': () => {
          const p = propsRef.current;
          if (
            !p.hasOpenDocument ||
            !p.activeLayer ||
            p.activeLayer.locked ||
            p.activeLayer.type !== 'raster'
          ) {
            return;
          }
          p.handleApplyReverseGradient();
        },
        'edit.hueSaturation': () => {
          const p = propsRef.current;
          if (
            !p.hasOpenDocument ||
            !p.activeLayer ||
            p.activeLayer.locked ||
            p.activeLayer.type !== 'raster'
          ) {
            return;
          }
          p.handleOpenTonalModal('hue-saturation');
        },

        // Layer
        'layer.newRaster': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleAddLayer('raster');
        },
        'layer.duplicate': () => {
          const p = propsRef.current;
          if (!p.hasOpenDocument || !p.activeLayer) return;
          if (p.selection) {
            p.handleCopySelectionToNewLayer();
          } else {
            p.duplicateLayer(p.activeLayerId);
          }
        },
        'layer.group': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleGroupSelectedLayers();
        },
        'layer.mergeDown': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.transformSession?.active) p.handleMergeDown?.();
        },
        'layer.mergeVisibleToNew': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.transformSession?.active) void p.handleMergeVisibleToNewLayer?.();
        },
        'layer.selectAbove': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.transformSession?.active) p.handleSelectAdjacentLayer?.('up');
        },
        'layer.selectBelow': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.transformSession?.active) p.handleSelectAdjacentLayer?.('down');
        },
        'layer.moveUp': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.transformSession?.active) p.handleMoveActiveLayer?.('up');
        },
        'layer.moveDown': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.transformSession?.active) p.handleMoveActiveLayer?.('down');
        },
        'layer.toggleClipping': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleToggleActiveLayerProperty?.('clipping');
        },
        'layer.toggleAlphaLock': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleToggleActiveLayerProperty?.('alphaLock');
        },
        'layer.toggleLock': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleToggleActiveLayerProperty?.('lock');
        },
        'layer.toggleVisibility': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleToggleActiveLayerProperty?.('visibility');
        },
        'layer.selectPixels': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleSelectLayerPixels?.();
        },
        'layer.delete': () => {
          const p = propsRef.current;
          if (!p.hasOpenDocument || p.transformSession?.active) return;
          if (p.handleDeleteSelectedLayers) {
            p.handleDeleteSelectedLayers();
          } else {
            p.handleDeleteSelectedLayer();
          }
        },
        'edit.flipLayerHorizontal': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleQuickTransformLayer?.('flip-h');
        },
        'edit.flipLayerVertical': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleQuickTransformLayer?.('flip-v');
        },
        'edit.rotateLayerCw': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleQuickTransformLayer?.('rotate-cw');
        },
        'edit.rotateLayerCcw': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.handleQuickTransformLayer?.('rotate-ccw');
        },
        'edit.fill': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.transformSession?.active) p.handleFillSelectionColor?.();
        },
        'edit.cropToSelection': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.transformSession?.active) p.handleCropToSelection?.();
        },

        // Canvas View
        'view.zoomIn': () => propsRef.current.zoomIn?.(),
        'view.zoomOut': () => propsRef.current.zoomOut?.(),
        'view.resetZoom': () => propsRef.current.resetZoomAndCenter?.(),
        'view.zoomActualSize': () => {
          if (propsRef.current.hasOpenDocument) propsRef.current.resetZoomTo100?.();
        },
        'view.resetRotation': () => propsRef.current.resetRotation?.(),
        'view.rotateLeft': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.isSpaceDown) p.rotateViewBy?.(-15);
        },
        'view.rotateRight': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.isSpaceDown) p.rotateViewBy?.(15);
        },
        ...Object.fromEntries(
          DOCK_PANEL_SHORTCUT_COMMANDS.map((cmd) => [
            cmd.id,
            () => {
              const panelId = parseDockPanelCommandId(cmd.id);
              if (!panelId) return;
              const outcome = workspaceStoreActions.toggleDockPanelFromShortcut(panelId);
              const title = td(DOCK_PANEL_META[panelId].title);
              propsRef.current.showToast(
                outcome === 'hidden'
                  ? t('{panel} panel hidden', { panel: title })
                  : t('{panel} panel shown', { panel: title })
              );
            },
          ])
        ),
        'page.previous': () => void projectManager.stepPage(-1),
        'page.next': () => void projectManager.stepPage(1),
        'view.grid': () => {
          const p = propsRef.current;
          if (!p.hasOpenDocument) return;
          const next = toggleCanvasGrid();
          p.showToast(next.enabled ? t('Grid: ON') : t('Grid: OFF'));
        },
        'view.flipHorizontal': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.isSpaceDown) p.toggleFlipHorizontal();
        },
        'view.flipVertical': () => {
          const p = propsRef.current;
          if (p.hasOpenDocument && !p.isSpaceDown) p.toggleFlipVertical();
        },
        'view.straightRuler': () => {
          const p = propsRef.current;
          if (!p.hasOpenDocument) return;
          const next = documentStoreActions.toggleStraightRuler();
          p.showToast(next.enabled ? t('Straight Ruler: ON') : t('Straight Ruler: OFF'));
        },
        'view.perspectiveRuler': () => {
          const p = propsRef.current;
          documentStoreActions.setPerspectiveRuler((prev) => {
            if (!prev) {
              const next = createDefaultPerspectiveRuler('2-point', p.dimensions);
              p.showToast(t('2-Point Perspective Ruler added to canvas'));
              return next;
            }
            const next = { ...prev, enabled: !prev.enabled };
            p.showToast(
              next.enabled ? t('Perspective Ruler: Shown') : t('Perspective Ruler: Hidden')
            );
            return next;
          });
        },
        'view.perspectiveSnap': () => {
          const p = propsRef.current;
          documentStoreActions.setPerspectiveRuler((prev) => {
            if (!prev) return null;
            const next = { ...prev, snapEnabled: !prev.snapEnabled };
            p.showToast(
              next.snapEnabled ? t('Perspective Snapping: ON') : t('Perspective Snapping: OFF')
            );
            return next;
          });
        },

        // Tools & Colors
        'tool.lassoErase': () => {
          toolStoreActions.selectTool('fill');
          toolStoreActions.updateFillSettings({ method: 'lasso-erase' });
        },
        'tool.3d': () => {
          if (propsRef.current.hasOpenDocument) {
            toolStoreActions.selectTool('3d');
          }
        },
        'tool.prevSubTool': () => {
          const res = stepSubTool(-1, getCachedCustomBrushes());
          if (res) propsRef.current.showToast(t('Sub Tool: {name}', { name: td(res.name) }));
        },
        'tool.nextSubTool': () => {
          const res = stepSubTool(1, getCachedCustomBrushes());
          if (res) propsRef.current.showToast(t('Sub Tool: {name}', { name: td(res.name) }));
        },
        'tool.prevTool': () => {
          const res = stepMainTool(-1, propsRef.current.hasOpenDocument);
          propsRef.current.showToast(t('Tool: {label}', { label: td(res.label) }));
        },
        'tool.nextTool': () => {
          const res = stepMainTool(1, propsRef.current.hasOpenDocument);
          propsRef.current.showToast(t('Tool: {label}', { label: td(res.label) }));
        },
        'tool.prevSubToolGroup': () => {
          const res = stepSubToolGroup(-1, getCachedCustomBrushes());
          if (res) {
            propsRef.current.showToast(
              res.activatedBrushName
                ? t('Group: {group} · {brush}', {
                    group: td(res.groupName),
                    brush: td(res.activatedBrushName),
                  })
                : t('Group: {group}', { group: td(res.groupName) })
            );
          }
        },
        'tool.nextSubToolGroup': () => {
          const res = stepSubToolGroup(1, getCachedCustomBrushes());
          if (res) {
            propsRef.current.showToast(
              res.activatedBrushName
                ? t('Group: {group} · {brush}', {
                    group: td(res.groupName),
                    brush: td(res.activatedBrushName),
                  })
                : t('Group: {group}', { group: td(res.groupName) })
            );
          }
        },
        'tool.brushSizeDown': () => stepBrush(-1),
        'tool.brushSizeUp': () => stepBrush(1),
        'color.swap': () => toolStoreActions.swapColors(),
        'color.reset': () => toolStoreActions.resetDefaultColors(),
        'color.transparent': () => {
          const next = toolStoreActions.toggleTransparentColor();
          propsRef.current.showToast(
            next ? t('Transparent ink mode active') : t('Color ink mode active')
          );
        },
      });

      return () => {
        shortcutManager.clearHandlers();
      };
    }, []);

    // Global Keyboard Shortcuts via ShortcutManager + Spring-Loaded Tools + Remappable Modifier Holds
    useEffect(() => {
      const clearModHold = () => {
        const mod = activeModHoldRef.current;
        if (!mod) return;
        activeModHoldRef.current = null;
        propsRef.current.isPipetteSamplingRef.current = false;
        toolStoreActions.setQuickModifiers({ isAltActive: false });
        if (useToolStore.getState().tool === mod.tempTool) {
          toolStoreActions.setToolRaw(mod.prevTool);
        }
      };

      const restoreSubToolSnapshot = (
        restored: { tool: ToolType; presetId: string } | null
      ) => {
        if (!restored) return;
        if (isBrushLikeTool(restored.tool)) {
          activateSubToolPreset(restored.presetId, getCachedCustomBrushes());
        } else {
          toolStoreActions.selectTool(restored.tool);
        }
      };

      const dispatchShortcutCommandDown = (
        e: KeyboardEventLike,
        preventDefault?: () => void
      ): boolean => {
        const p = propsRef.current;
        const uiState = useUiStore.getState();
        const overrides = uiState.appSettings.shortcuts;
        shortcutManager.setOverrides(overrides);
        const matched = shortcutManager.matchEvent(e, overrides);
        if (!matched) return false;

        // Guard special contextual exceptions before preventDefault
        if (matched.id === 'edit.copy' || matched.id === 'edit.cut') {
          const textSel = window.getSelection()?.toString();
          if (textSel && textSel.length > 0) return false;
        }
        if (
          (matched.id === 'view.togglePalettes' ||
            matched.id === 'view.toggleQuickBrushPanel' ||
            matched.id === 'view.toggleLeftPanel') &&
          p.textSession
        ) {
          return false;
        }
        if (
          (matched.id === 'view.flipHorizontal' || matched.id === 'view.flipVertical') &&
          p.isSpaceDown
        ) {
          return false;
        }

        // While a Transform session is active, block all non-navigation shortcuts so the user
        // cannot switch tools, edit layers, or trigger unrelated commands until they apply or cancel.
        if (p.transformSession?.active) {
          // Let TransformOverlay handle Delete/Backspace for deleting puppet pins / cage points
          if (matched.id === 'edit.delete') {
            return false;
          }
          if (!TRANSFORM_ALLOWED_SHORTCUT_IDS.has(matched.id)) {
            if (!e.repeat) {
              preventDefault?.();
              p.showToast(t('Finish or cancel the current transform first'));
              if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('ink:transform-attention'));
              }
            }
            return true;
          }
        }

        // Direct SubTool shortcut (with spring-loaded hold-to-revert support)
        if (matched.subToolPresetId) {
          if (e.repeat) return true;
          clearModHold();
          preventDefault?.();
          const toolState = useToolStore.getState();
          const activated = subToolSpringControllerRef.current.handleSubToolKeyDown(
            e.code || matched.id,
            matched.subToolPresetId,
            toolState.tool,
            selectActiveSubToolPresetId(toolState)
          );
          if (activated) {
            const res = activateSubToolPreset(matched.subToolPresetId, getCachedCustomBrushes());
            if (res) p.showToast(t('Sub Tool: {name}', { name: td(res.name) }));
          }
          return true;
        }

        // Direct Custom / Built-in SubTool Group shortcut
        if (matched.subToolGroupId) {
          if (e.repeat) return true;
          clearModHold();
          preventDefault?.();
          const res = activateSubToolGroup(matched.subToolGroupId, getCachedCustomBrushes());
          if (res) {
            p.showToast(
              res.activatedBrushName
                ? t('Group: {group} · {brush}', {
                    group: td(res.groupName),
                    brush: td(res.activatedBrushName),
                  })
                : t('Group: {group}', { group: td(res.groupName) })
            );
          }
          return true;
        }

        if (matched.springLoaded && matched.toolId) {
          if (e.repeat) return true;
          preventDefault?.();
          const currentTool = useToolStore.getState().tool;
          const nextTool = springControllerRef.current.handleToolKeyDown(
            e.code || matched.id,
            matched.toolId,
            currentTool
          );
          if (nextTool) {
            toolStoreActions.selectTool(nextTool);
          }
          return true;
        }

        if (
          e.repeat &&
          (NON_REPEATABLE_COMMANDS.has(matched.id) ||
            matched.id.startsWith(DOCK_PANEL_COMMAND_PREFIX))
        ) {
          return true;
        }

        clearModHold();
        preventDefault?.();
        shortcutManager.executeCommand(matched.id);
        return true;
      };

      const handleKeyDown = (e: KeyboardEvent) => {
        if (isImeComposing(e)) {
          return;
        }
        const p = propsRef.current;
        const uiState = useUiStore.getState();
        const isModalOpen =
          selectIsAnyModalOpen(uiState, p.isHostModalOpen) ||
          uiState.isLoadingFile ||
          useStudio3DStore.getState().isTheaterOpen;
        if (isModalOpen || isEditableTarget(e.target, e)) {
          return;
        }

        const modSettings = uiState.appSettings.modifierKeys;

        // If Space is already held and Alt is pressed while Alt+Space is bound, prevent menu focus
        // and avoid triggering bare-Alt temporary tool hold (e.g. Eyedropper).
        if (p.isSpaceDown && e.key === 'Alt' && modSettings.altSpace !== 'none') {
          e.preventDefault();
          return;
        }

        // 1. Bare modifier key temporary tool holds (Alt / Ctrl / Shift remappable to Eyedropper or Temp Eraser)
        if (
          (e.key === 'Alt' || e.key === 'Control' || e.key === 'Shift') &&
          !p.isSpaceDown &&
          !p.isDrawingRef.current &&
          !p.isSelectionPenDrawingRef.current &&
          !p.transformSession?.active
        ) {
          const onlyAlt = e.key === 'Alt' && !e.ctrlKey && !e.metaKey && !e.shiftKey;
          const onlyCtrl = e.key === 'Control' && !e.metaKey && !e.altKey && !e.shiftKey;
          const onlyShift = e.key === 'Shift' && !e.ctrlKey && !e.metaKey && !e.altKey;

          const curState = useToolStore.getState();
          // Active selection combine tools (Marquee, Lasso, Magic Wand) own bare Alt (Subtract)
          // and bare Shift (Add); keep bare Alt from activating the Windows/WebView2 menu bar
          // and mask reserved modifier slots so global Modifier Key settings never override them.
          if (onlyAlt && isModifierSlotReservedByTool('alt', curState.tool)) {
            e.preventDefault();
            return;
          }

          const effectiveModSettings = getEffectiveModifierKeysForTool(modSettings, curState.tool);
          let action: ModifierAction = 'none';
          let modKey: 'Alt' | 'Control' | 'Shift' | null = null;
          if (onlyAlt) {
            action = effectiveModSettings.alt;
            modKey = 'Alt';
          } else if (onlyCtrl) {
            action = effectiveModSettings.ctrl;
            modKey = 'Control';
          } else if (onlyShift) {
            action = effectiveModSettings.shift;
            modKey = 'Shift';
          }

          const tempTool = modifierActionToTempTool(action);
          if (tempTool && modKey) {
            const reserveAltForActiveTool =
              modKey === 'Alt' &&
              tempTool === 'pipette' &&
              (Boolean(p.transformSession?.active) ||
                Boolean(p.textSession) ||
                (curState.tool === 'retouch' && curState.retouchSettings.mode === 'clone-stamp') ||
                curState.tool === 'pen' ||
                curState.tool === '3d');
            if (reserveAltForActiveTool) {
              return;
            }
            if (modKey === 'Alt') e.preventDefault();
            if (!activeModHoldRef.current && !e.repeat) {
              const currentTool = curState.tool;
              if (currentTool !== tempTool) {
                activeModHoldRef.current = { modKey, prevTool: currentTool, tempTool };
                if (modKey === 'Alt') {
                  toolStoreActions.setQuickModifiers({ isAltActive: true });
                }
                toolStoreActions.setToolRaw(tempTool);
              }
            }
            return;
          }
        }

        // Cancel temporary modifier tool if combined with another modifier/Space (e.g. Ctrl+Alt brush resize)
        if (
          activeModHoldRef.current &&
          (e.code === 'Space' ||
            e.key === ' ' ||
            (activeModHoldRef.current.modKey === 'Alt' && (e.ctrlKey || e.metaKey || e.shiftKey)) ||
            (activeModHoldRef.current.modKey === 'Control' && (e.altKey || e.shiftKey || e.metaKey)) ||
            (activeModHoldRef.current.modKey === 'Shift' && (e.ctrlKey || e.metaKey || e.altKey)))
        ) {
          clearModHold();
        }

        // 2. Match against centralized ShortcutManager (static + dynamic subtools + OS/Win keys)
        if (dispatchShortcutCommandDown(e, () => e.preventDefault())) {
          return;
        }

        // 3. Contextual Escape / Enter fallbacks for active sessions
        // (TransformOverlay owns Escape / Enter while transformSession.active is true)
        const key = e.key.toLowerCase();
        if (key === 'escape') {
          if (p.transformSession?.active) {
            return;
          } else if (p.textSession) {
            e.preventDefault();
            p.handleCancelText();
          } else if (p.selection) {
            e.preventDefault();
            p.handleDeselect();
          }
        } else if (key === 'enter') {
          if (p.transformSession?.active) {
            return;
          }
        }
      };

      const handleKeyUp = (e: KeyboardEvent) => {
        // 1. Release spring-loaded tool & subtool holds (> 250ms or used while held)
        const curToolState = useToolStore.getState();
        const restored = springControllerRef.current.handleKeyUp(e.code, curToolState.tool);
        if (restored) {
          toolStoreActions.selectTool(restored);
        }
        const restoredSub = subToolSpringControllerRef.current.handleKeyUp(
          e.code,
          curToolState.tool,
          selectActiveSubToolPresetId(curToolState)
        );
        restoreSubToolSnapshot(restoredSub);

        // 2. Release temporary modifier-key tool hold (or suppress Alt menu-bar focus for selection tools)
        const mod = activeModHoldRef.current;
        if (mod) {
          const released =
            (mod.modKey === 'Alt' && (e.key === 'Alt' || !e.altKey)) ||
            (mod.modKey === 'Control' && (e.key === 'Control' || !e.ctrlKey)) ||
            (mod.modKey === 'Shift' && (e.key === 'Shift' || !e.shiftKey));
          if (released) {
            if (mod.modKey === 'Alt') e.preventDefault();
            clearModHold();
          }
        } else if (
          e.key === 'Alt' &&
          !e.ctrlKey &&
          !e.metaKey &&
          isModifierSlotReservedByTool('alt', curToolState.tool)
        ) {
          e.preventDefault();
        }
      };

      const handlePointerDownMarkUsed = (e: PointerEvent) => {
        springControllerRef.current.markUsedWhileHeld();
        subToolSpringControllerRef.current.markUsedWhileHeld();

        // Self-heal stuck temporary modifier tool holds (e.g., Windows/WebView2 swallowed Alt keyup):
        // if the modifier key is no longer physically pressed when the user clicks/touches down,
        // restore the previous tool immediately in capture phase before canvas handlers dispatch.
        const mod = activeModHoldRef.current;
        if (mod) {
          const stillHeld =
            (mod.modKey === 'Alt' && e.altKey) ||
            (mod.modKey === 'Control' && e.ctrlKey) ||
            (mod.modKey === 'Shift' && e.shiftKey);
          if (!stillHeld) {
            clearModHold();
          }
        }
      };

      const handleWindowBlur = () => {
        const curToolState = useToolStore.getState();
        const restored = springControllerRef.current.cancel(curToolState.tool);
        if (restored) {
          toolStoreActions.selectTool(restored);
        }
        const restoredSub = subToolSpringControllerRef.current.cancel(
          curToolState.tool,
          selectActiveSubToolPresetId(curToolState)
        );
        restoreSubToolSnapshot(restoredSub);
        clearModHold();
      };

      const handleVisibilityChange = () => {
        if (typeof document !== 'undefined' && document.hidden) {
          handleWindowBlur();
        }
      };

      // Subscribe to native Windows OS-key (Win-key) hotkeys delivered by Tauri backend
      const unsubNativeOsHotkeys = subscribeNativeOsHotkeys((ev) => {
        if (ev.isRecording) return;
        const p = propsRef.current;
        const uiState = useUiStore.getState();
        const isModalOpen =
          selectIsAnyModalOpen(uiState, p.isHostModalOpen) ||
          uiState.isLoadingFile ||
          useStudio3DStore.getState().isTheaterOpen;
        if (ev.phase === 'keyup') {
          const curToolState = useToolStore.getState();
          const restored = springControllerRef.current.handleKeyUp(ev.code, curToolState.tool);
          if (restored) toolStoreActions.selectTool(restored);
          const restoredSub = subToolSpringControllerRef.current.handleKeyUp(
            ev.code,
            curToolState.tool,
            selectActiveSubToolPresetId(curToolState)
          );
          restoreSubToolSnapshot(restoredSub);
          return;
        }
        if (isModalOpen || isEditableTarget(document.activeElement)) {
          return;
        }
        dispatchShortcutCommandDown(ev);
      });

      window.addEventListener('keydown', handleKeyDown);
      window.addEventListener('keyup', handleKeyUp, true);
      window.addEventListener('pointerdown', handlePointerDownMarkUsed, true);
      window.addEventListener('blur', handleWindowBlur);
      document.addEventListener('visibilitychange', handleVisibilityChange);
      return () => {
        unsubNativeOsHotkeys();
        window.removeEventListener('keydown', handleKeyDown);
        window.removeEventListener('keyup', handleKeyUp, true);
        window.removeEventListener('pointerdown', handlePointerDownMarkUsed, true);
        window.removeEventListener('blur', handleWindowBlur);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      };
    }, []);

    // Drag and drop onto application window
    useEffect(() => {
      const handleDragOver = (e: DragEvent) => {
        e.preventDefault();
      };

      const handleDrop = async (e: DragEvent) => {
        e.preventDefault();
        const p = propsRef.current;
        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
          const file = e.dataTransfer.files[0];
          if (isSupportedBrushFileName(file.name)) {
            try {
              uiStoreActions.setLoading(
                true,
                t('Importing Brush: {fileName}...', { fileName: file.name })
              );
              if (isBrushPackFileName(file.name)) {
                p.showToast(describeBrushPackImport(await importBrushPack(file)));
                return;
              }
              const parsedBrush = await importBrushFile(file);
              p.showToast(t('Imported brush "{name}"', { name: parsedBrush.name }));
            } catch (err: unknown) {
              console.error('Failed to import brush:', err);
              const msg = err instanceof Error ? err.message : t('Failed to import brush file.');
              p.showToast(msg);
            } finally {
              uiStoreActions.setLoading(false, '');
            }
            return;
          }
          // With a document open, image/SVG drops are layer imports handled by
          // useExternalFileDrop — skip the document opener so the file is not
          // also (mis)processed as a document to open, which fails for images.
          if (p.hasOpenDocument && filterDroppedImageFiles([file]).accepted.length > 0) {
            return;
          }
          p.handleProcessFile(file);
        }
      };

      window.addEventListener('dragover', handleDragOver);
      window.addEventListener('drop', handleDrop);
      return () => {
        window.removeEventListener('dragover', handleDragOver);
        window.removeEventListener('drop', handleDrop);
      };
    }, []);

    return null;
  }
);

GlobalShortcutListener.displayName = 'GlobalShortcutListener';
