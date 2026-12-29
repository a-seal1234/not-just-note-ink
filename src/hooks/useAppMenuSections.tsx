import { useEffect, useMemo, useState } from 'react';
import {
  AdjustmentType,
  AnimationTimeline,
  CanvasDimensions,
  CanvasSelection,
  CmykStandard,
  ExpressionColor,
  FilterType,
  LayerItem,
  MenuSection,
  SoftProofSettings,
  TransformMode,
  isFolderLikeLayer,
} from '../types/editor';
import { ADJUSTMENT_LABELS, ADJUSTMENT_TYPES } from '../utils/adjustmentTypes';
import { PerspectiveRuler, StraightRuler } from '../types/perspective';
import {
  AnimationCelInsertMode,
  createDefaultAnimationTimeline,
  getCelInsertAvailability,
} from '../utils/animationEngine';
import { createDefaultPerspectiveRuler, applyWormsEyePreset } from '../utils/perspectiveMath';
import { SYMMETRY_MODE_OPTIONS, useSymmetryRulerState } from '../utils/symmetryRuler';
import {
  CANVAS_GRID_SIZE_PRESETS,
  CANVAS_GRID_SUBDIVISION_PRESETS,
  readCanvasGrid,
  subscribeCanvasGrid,
  updateCanvasGrid,
} from '../utils/canvasGrid';
import { projectManager } from '../services/projectManager';
import { projectStoreActions, useProjectStore } from '../stores/useProjectStore';
import { isTauriDesktop } from '../utils/osFileOpen';
import {
  buildExportableBrush,
  exportBrushToInkbFile,
  describeBrushPackImport,
  importBrushFile,
  importBrushPack,
  isBrushPackFileName,
} from '../utils/inkbBrushFormat';
import { getCachedCustomBrushes } from '../utils/brushStorage';
import { DEFAULT_BRUSH_PRESET_ID } from '../utils/brushPresetManager';
import { Bug } from 'lucide-react';
import { COMMUNITY_LINKS } from '../components/SocialIcons';
import { GITHUB_ISSUES_URL, openExternalUrl } from '../utils/externalLinks';
import { TonalCorrectionType } from '../utils/toolConfigs';
import {
  documentStoreActions,
  toolStoreActions,
  uiStoreActions,
  useDocumentStore,
  selectActiveSubToolPresetId,
  useToolStore,
  useUiStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../stores';
import {
  ALL_DOCK_PANEL_IDS,
  BUILT_IN_WORKSPACE_PRESET_IDS,
  DOCK_PANEL_META,
  WORKSPACE_PRESET_LABELS,
} from '../types/workspace';
import { listVisiblePanelIds } from '../utils/workspacePresets';
import { isTauriEnvironment } from './useMultiplayer';
import { updaterService } from '../services/updaterService';
import { useUpdaterStore } from '../stores/useUpdaterStore';
import { useI18n } from '../i18n';
import {
  DEFAULT_COMMANDS,
  detectShortcutPlatform,
  getOsModifierDisplayName,
  parseShortcut,
  resolveCommandShortcut,
  getDockPanelCommandId,
} from '../utils/shortcutManager';
import {
  areDeleteTargetsBlockedByLock,
  isLayerEffectivelyLocked,
} from './layerManager/layerTreeOps';

export interface UseAppMenuSectionsParams {
  /** Opens the collaboration dialog; its top-bar button is optional, so the menu offers it too. */
  onOpenCollabModal?: (open: true) => void;
  hasOpenDocument: boolean;
  dimensions: CanvasDimensions;
  layers: LayerItem[];
  selectedLayerIds: string[];
  activeLayer: LayerItem | undefined;
  activeLayerId: string;
  selection: CanvasSelection | null;
  canUndo: boolean;
  canRedo: boolean;
  flipX: boolean;
  flipY: boolean;
  perspectiveRuler: PerspectiveRuler | null;
  straightRuler?: StraightRuler | null;
  softProofSettings: SoftProofSettings;
  activeAnimationTimeline: AnimationTimeline | null;
  clearCanvas: () => void;
  handleUndo: () => void;
  redo: () => void;
  handleTriggerOpenFile: () => void;
  handleTriggerImport3DFile: () => void;
  handleSave: () => void;
  handleSaveIncremental?: () => void;
  handleSaveAs: () => void;
  handleExportImage: () => void;
  handleCutSelection: () => void;
  handleCopySelection: () => void;
  handleMoveSelectionToNewLayer: () => void;
  handleClearSelection: () => void;
  handleDeleteOutsideSelection: () => void;
  handleCopySelectedLayer: () => void;
  handlePasteSelectedLayer: () => void;
  handleTriggerPasteFromFile: () => void;
  handleDeleteSelectedLayer: () => void;
  handleClearActiveLayer: () => void;
  handleStartTransform: (initialMode?: TransformMode) => void;
  handleDeselect: () => void;
  handleFillSelectionColor: () => void;
  handleOpenTonalModal: (type: TonalCorrectionType) => void;
  handleApplyReverseGradient: () => void;
  handleSelectAll: () => void;
  handleInvertSelection: () => void;
  handleExpandSelection: (pixels?: number) => void;
  handleContractSelection: (pixels?: number) => void;
  handleFeatherSelection: (radius?: number) => void;
  /** Opens the amount dialog for Expand / Contract / Feather. Falls back to 5px when absent. */
  handlePromptSelectionAmount?: (kind: 'expand' | 'contract' | 'feather') => void;
  handleSelectLayerPixels?: () => void;
  handleCropToSelection?: () => void;
  handleQuickTransformLayer?: (
    op: 'flip-h' | 'flip-v' | 'rotate-cw' | 'rotate-ccw' | 'rotate-180'
  ) => void;
  handleMergeVisibleToNewLayer?: () => void;
  handleSelectAdjacentLayer?: (direction: 'up' | 'down') => void;
  handleMoveActiveLayer?: (direction: 'up' | 'down') => void;
  handleToggleActiveLayerProperty?: (prop: 'clipping' | 'alphaLock' | 'lock' | 'visibility') => void;
  rotateViewBy?: (deltaDeg: number) => void;
  handleAddLayer: (type?: 'raster' | 'folder' | 'vector') => void;
  handleFillScreentone?: () => void;
  toggleTone?: (layerId: string) => void;
  handleOpenAdjustmentModal: (
    layerId?: string,
    initialType?: AdjustmentType
  ) => void;
  addLayerMask: (layerId: string, options?: { invert?: boolean }) => void;
  removeLayerMask: (layerId: string) => void;
  toggleLayerMask: (layerId: string) => void;
  toggleMaskLinked: (layerId: string) => void;
  duplicateLayer: (layerId: string) => void;
  handleMergeDown: () => void;
  handleMergeFolder?: (folderId?: string) => void;
  handleOpenLayerStylesModal: (layerId?: string) => void;
  toggleLayerColor: (layerId: string) => void;
  handleConvertLayer: (layerId: string, mode: ExpressionColor) => void;
  deleteLayer: (layerId: string) => void;
  handleDeleteSelectedLayers?: () => void;
  handleOpenFilter: (type: FilterType) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoomAndCenter: () => void;
  resetZoomTo100: () => void;
  resetRotation: () => void;
  toggleFlipHorizontal: () => void;
  toggleFlipVertical: () => void;
  resetViewFlip: () => void;
  handleUpdateAnimationTimeline: (timeline: AnimationTimeline | null) => void;
  handleAddAnimationCel: (frameIndex: number) => void;
  handleAnimationCelAction?: (mode: AnimationCelInsertMode, targetFrame: number) => void;
  handleAddDefaultFrameFolder?: () => void;
  handleRasterizeLayer?: (layerId: string) => void;
  isTimelapseRecording?: boolean;
  handleToggleTimelapseRecording?: () => void;
  showToast: (msg: string) => void;
}

export function useAppMenuSections(params: UseAppMenuSectionsParams): MenuSection[] {
  const {
    onOpenCollabModal,
    hasOpenDocument,
    dimensions,
    layers,
    selectedLayerIds,
    activeLayer,
    activeLayerId,
    selection,
    canUndo,
    canRedo,
    flipX,
    flipY,
    perspectiveRuler,
    straightRuler,
    softProofSettings,
    activeAnimationTimeline,
    clearCanvas,
    handleUndo,
    redo,
    handleTriggerOpenFile,
    handleTriggerImport3DFile,
    handleSave,
    handleSaveIncremental,
    handleSaveAs,
    handleExportImage,
    handleCutSelection,
    handleCopySelection,
    handleMoveSelectionToNewLayer,
    handleClearSelection,
    handleDeleteOutsideSelection,
    handleCopySelectedLayer,
    handlePasteSelectedLayer,
    handleTriggerPasteFromFile,
    handleDeleteSelectedLayer,
    handleClearActiveLayer,
    handleStartTransform,
    handleDeselect,
    handleFillSelectionColor,
    handleOpenTonalModal,
    handleApplyReverseGradient,
    handleSelectAll,
    handleInvertSelection,
    handleExpandSelection,
    handleContractSelection,
    handleFeatherSelection,
    handlePromptSelectionAmount,
    handleSelectLayerPixels,
    handleCropToSelection,
    handleQuickTransformLayer,
    handleMergeVisibleToNewLayer,
    handleSelectAdjacentLayer,
    handleMoveActiveLayer,
    handleToggleActiveLayerProperty,
    rotateViewBy,
    handleAddLayer,
    handleFillScreentone,
    toggleTone,
    handleOpenAdjustmentModal,
    addLayerMask,
    removeLayerMask,
    toggleLayerMask,
    toggleMaskLinked,
    duplicateLayer,
    handleMergeDown,
    handleMergeFolder,
    handleOpenLayerStylesModal,
    toggleLayerColor,
    handleConvertLayer,
    deleteLayer,
    handleDeleteSelectedLayers,
    handleOpenFilter,
    zoomIn,
    zoomOut,
    resetZoomAndCenter,
    resetZoomTo100,
    resetRotation,
    toggleFlipHorizontal,
    toggleFlipVertical,
    resetViewFlip,
    handleUpdateAnimationTimeline,
    handleAddAnimationCel,
    handleAnimationCelAction,
    handleAddDefaultFrameFolder,
    handleRasterizeLayer,
    isTimelapseRecording = false,
    handleToggleTimelapseRecording,
    showToast,
  } = params;

  const { t, tc, td } = useI18n();
  const isFilterDisabled =
    !hasOpenDocument || !activeLayer || activeLayer.type !== 'raster' || activeLayer.locked;
  const activePreset = useWorkspaceStore((s) => s.activePreset);
  const activeSavedWorkspaceId = useWorkspaceStore((s) => s.activeSavedWorkspaceId);
  const savedWorkspaces = useWorkspaceStore((s) => s.savedWorkspaces);
  const leftHandedMode = useWorkspaceStore((s) => s.leftHandedMode);
  const workspaceLocks = useWorkspaceStore((s) => s.workspaceLocks);
  const workspaceLayout = useWorkspaceStore((s) => s.layout);
  const palettesHidden = useWorkspaceStore((s) => s.palettesHidden);
  const quickBrushPanelVisible = useWorkspaceStore((s) => s.quickBrushPanel.visible);
  const showStatusBar = useWorkspaceStore((s) => s.showStatusBar);
  const showDocumentTabs = useWorkspaceStore((s) => s.showDocumentTabs);
  const showCommandBar = useWorkspaceStore((s) => s.showCommandBar);
  const showToolOptionsBar = useWorkspaceStore((s) => s.showToolOptionsBar);
  const navigatorPreviewMode = useWorkspaceStore((s) => s.navigatorPreviewMode);
  const isAppearanceStudioOpen = useUiStore((s) => s.isAppearanceStudioOpen);
  const shortcutOverrides = useUiStore((s) => s.appSettings.shortcuts);
  // Menu hints follow the user's custom shortcut bindings instead of hard-coded defaults.
  const sc = useMemo(() => {
    const platform = detectShortcutPlatform();
    const cache = new Map<string, string | undefined>();
    return (commandId: string): string | undefined => {
      if (cache.has(commandId)) return cache.get(commandId);
      const cmd = DEFAULT_COMMANDS.find((c) => c.id === commandId);
      let label: string | undefined;
      if (cmd) {
        const parsed = parseShortcut(resolveCommandShortcut(cmd, shortcutOverrides));
        if (parsed) {
          const parts: string[] = [];
          if (parsed.ctrl) parts.push(platform === 'mac' && !parsed.meta ? 'Cmd' : 'Ctrl');
          if (parsed.meta) parts.push(getOsModifierDisplayName(platform));
          if (parsed.shift) parts.push('Shift');
          if (parsed.alt) parts.push('Alt');
          parts.push(parsed.ctrl && parsed.key === '=' ? '+' : parsed.key);
          label = parts.join('+');
        }
      }
      cache.set(commandId, label);
      return label;
    };
  }, [shortcutOverrides]);
  const searchCommandsShortcut = sc('app.searchCommands');
  const valueCheckEnabled = useDocumentStore((s) => s.valueCheckEnabled);
  const toneArea = useUiStore((s) => s.toneArea);
  const [canvasGrid, setCanvasGrid] = useState(readCanvasGrid);
  const hasProject = useProjectStore((s) => s.project !== null);
  const showPrintGuides = useProjectStore((s) => s.showPrintGuides);
  useEffect(() => subscribeCanvasGrid(setCanvasGrid), []);
  const visiblePanels = useMemo(() => listVisiblePanelIds(workspaceLayout), [workspaceLayout]);
  const [symmetryRuler, updateSymmetryRuler] = useSymmetryRulerState();
  const isSymmetryActive = symmetryRuler.enabled && symmetryRuler.mode !== 'off';
  const validLayerIds = useMemo(() => new Set(layers.map((l) => l.id)), [layers]);
  const celInsertAvail = useMemo(
    () =>
      activeAnimationTimeline
        ? getCelInsertAvailability(
            activeAnimationTimeline,
            activeAnimationTimeline.currentFrame,
            validLayerIds
          )
        : null,
    [activeAnimationTimeline, validLayerIds]
  );

  return useMemo(
    () => [
      {
        id: 'file',
        label: t('File'),
        items: [
          {
            id: 'file-new',
            label: t('New...'),
            shortcut: sc('file.new'),
            onClick: () => uiStoreActions.setNewCanvasModalOpen(true),
          },
          {
            id: 'file-new-project',
            label: t('New Comic Project...'),
            disabled: !isTauriDesktop(),
            onClick: () => uiStoreActions.setNewProjectModalOpen(true),
          },
          {
            id: 'file-open',
            label: t('Open...'),
            shortcut: sc('file.open'),
            onClick: handleTriggerOpenFile,
          },
          {
            id: 'file-import-brush',
            label: t('Import Brush (.inkb, .sut, .sutg)...'),
            onClick: () => {
              const input = document.createElement('input');
              input.type = 'file';
              input.accept = '.inkb,.sut,.sutg';
              input.onchange = async () => {
                const file = input.files?.[0];
                if (file) {
                  try {
                    uiStoreActions.setLoading(true, t('Importing Brush: {name}...', { name: file.name }));
                    if (isBrushPackFileName(file.name)) {
                      showToast(describeBrushPackImport(await importBrushPack(file)));
                      return;
                    }
                    const parsedBrush = await importBrushFile(file);
                    showToast(t('Imported brush "{name}"', { name: parsedBrush.name }));
                  } catch (err: unknown) {
                    const msg =
                      err instanceof Error ? err.message : t('Failed to import brush file.');
                    showToast(msg);
                  } finally {
                    uiStoreActions.setLoading(false, '');
                  }
                }
              };
              input.click();
            },
          },
          ...(isTauriEnvironment()
            ? [
                {
                  id: 'file-import-clip-studio',
                  label: t('Import from Clip Studio...'),
                  onClick: () => uiStoreActions.setClipStudioImportOpen(true),
                },
              ]
            : []),
          {
            id: 'file-export-brush',
            label: t('Export Active Brush (.inkb)...'),
            onClick: async () => {
              try {
                const toolState = useToolStore.getState();
                const presetId = selectActiveSubToolPresetId(toolState) || DEFAULT_BRUSH_PRESET_ID;
                const exportable = buildExportableBrush(
                  presetId,
                  getCachedCustomBrushes(),
                  toolState.brushSettings
                );
                const result = await exportBrushToInkbFile(exportable);
                if (result.exported) {
                  showToast(t('Exported brush "{name}"', { name: result.fileName }));
                }
              } catch (err: unknown) {
                const msg =
                  err instanceof Error ? err.message : t('Failed to export brush.');
                showToast(msg);
              }
            },
          },
          {
            id: 'file-import-3d',
            label: t('Import 3D Model (.glb, .obj)...'),
            disabled: !hasOpenDocument,
            onClick: handleTriggerImport3DFile,
          },
          { id: 'file-div-1', label: '', divider: true },
          {
            id: 'file-save',
            label: t('Save'),
            shortcut: sc('file.save'),
            disabled: !hasOpenDocument,
            onClick: handleSave,
          },
          {
            id: 'file-save-incremental',
            label: t('Save Incremental'),
            shortcut: sc('file.saveIncremental'),
            disabled: !hasOpenDocument,
            onClick: () => handleSaveIncremental?.(),
          },
          {
            id: 'file-save-as',
            label: t('Save As...'),
            shortcut: sc('file.saveAs'),
            disabled: !hasOpenDocument,
            onClick: handleSaveAs,
          },
          {
            id: 'file-export-image',
            label: t('Export Image...'),
            disabled: !hasOpenDocument,
            onClick: handleExportImage,
          },
          {
            id: 'file-export-debug-log',
            label: t('Export Debug Log'),
            onClick: () => {
              import('../utils/debugLog').then((m) => m.exportDebugLog());
            },
          },
          {
            id: 'file-export-pages',
            label: t('Export Pages...'),
            disabled: !hasProject,
            onClick: () => uiStoreActions.setExportPagesModalOpen(true),
          },
          {
            id: 'file-page-numbers',
            label: t('Page Numbers...'),
            disabled: !hasProject,
            onClick: () => uiStoreActions.setPageNumbersModalOpen(true),
          },
          {
            id: 'file-timelapse-submenu',
            label: t('Time-lapse'),
            disabled: !hasOpenDocument,
            submenu: [
              {
                id: 'file-timelapse-record',
                label: isTimelapseRecording ? t('Pause Time-lapse Recording') : t('Record Time-lapse'),
                checked: isTimelapseRecording,
                onClick: () => handleToggleTimelapseRecording?.(),
              },
              {
                id: 'file-timelapse-export',
                label: t('Preview & Export Time-lapse...'),
                onClick: () => uiStoreActions.setTimelapseExportModalOpen(true),
              },
            ],
          },
          { id: 'file-div-2', label: '', divider: true },
          {
            id: 'file-clear',
            label: t('Clear Canvas'),
            danger: true,
            disabled: !hasOpenDocument,
            onClick: clearCanvas,
          },
        ],
      },
      {
        id: 'edit',
        label: t('Edit'),
        items: [
          {
            id: 'edit-undo',
            label: t('Undo'),
            shortcut: sc('edit.undo'),
            disabled: !hasOpenDocument || !canUndo,
            onClick: handleUndo,
          },
          {
            id: 'edit-redo',
            label: t('Redo'),
            shortcut: sc('edit.redo'),
            disabled: !hasOpenDocument || !canRedo,
            onClick: redo,
          },
          { id: 'edit-div-1', label: '', divider: true },
          {
            id: 'edit-cut',
            label: t('Cut'),
            shortcut: sc('edit.cut'),
            disabled: !hasOpenDocument || !activeLayer || !selection,
            onClick: handleCutSelection,
          },
          {
            id: 'edit-copy',
            label: t('Copy'),
            shortcut: sc('edit.copy'),
            disabled: !hasOpenDocument || !activeLayer,
            onClick: selection ? handleCopySelection : handleCopySelectedLayer,
          },
          {
            id: 'edit-paste',
            label: t('Paste'),
            shortcut: sc('edit.paste'),
            disabled: !hasOpenDocument,
            onClick: handlePasteSelectedLayer,
          },
          {
            id: 'edit-move-selection-layer',
            label: t('Move Selection to New Layer'),
            shortcut: sc('edit.moveSelectionToNewLayer'),
            disabled: !hasOpenDocument || !activeLayer || !selection,
            onClick: handleMoveSelectionToNewLayer,
          },
          {
            id: 'edit-paste-file',
            label: t('Paste from file...'),
            disabled: !hasOpenDocument,
            onClick: handleTriggerPasteFromFile,
          },
          {
            id: 'edit-import-3d',
            label: t('Import 3D File (.glb, .obj)...'),
            disabled: !hasOpenDocument,
            onClick: handleTriggerImport3DFile,
          },
          {
            id: 'edit-delete',
            // Mirrors Delete / Backspace: clears selected pixels when there is a selection, otherwise clears the active layer content
            label: selection ? t('Delete Selected Pixels') : t('Clear Active Layer'),
            shortcut: sc('edit.delete'),
            disabled:
              !hasOpenDocument ||
              !activeLayer ||
              isLayerEffectivelyLocked(layers, activeLayer.id),
            onClick: selection ? handleClearSelection : handleClearActiveLayer,
          },
          ...(selection
            ? [
                {
                  id: 'edit-clear-layer',
                  label: t('Clear Active Layer'),
                  disabled:
                    !hasOpenDocument ||
                    !activeLayer ||
                    isLayerEffectivelyLocked(layers, activeLayer.id),
                  onClick: handleClearActiveLayer,
                },
              ]
            : []),
          {
            id: 'edit-transform',
            label: t('Free Transform'),
            shortcut: sc('edit.transform'),
            disabled: !hasOpenDocument,
            onClick: () => handleStartTransform('affine'),
          },
          {
            id: 'edit-puppet-warp',
            label: t('Puppet Warp'),
            shortcut: sc('edit.puppetWarp'),
            disabled: !hasOpenDocument,
            onClick: () => handleStartTransform('puppet'),
          },
          {
            id: 'edit-cage-transform',
            label: t('Cage Transform'),
            disabled: !hasOpenDocument,
            onClick: () => handleStartTransform('cage'),
          },
          {
            id: 'edit-rotate-flip-submenu',
            label: t('Rotate / Flip Layer'),
            disabled:
              !hasOpenDocument || !handleQuickTransformLayer || !activeLayer || Boolean(activeLayer.locked),
            submenu: [
              {
                id: 'edit-flip-layer-h',
                label: t('Flip Horizontal'),
                shortcut: sc('edit.flipLayerHorizontal'),
                onClick: () => handleQuickTransformLayer?.('flip-h'),
              },
              {
                id: 'edit-flip-layer-v',
                label: t('Flip Vertical'),
                shortcut: sc('edit.flipLayerVertical'),
                onClick: () => handleQuickTransformLayer?.('flip-v'),
              },
              { id: 'edit-rotate-flip-div', label: '', divider: true },
              {
                id: 'edit-rotate-layer-cw',
                label: t('Rotate 90° Clockwise'),
                shortcut: sc('edit.rotateLayerCw'),
                onClick: () => handleQuickTransformLayer?.('rotate-cw'),
              },
              {
                id: 'edit-rotate-layer-ccw',
                label: t('Rotate 90° Counter-Clockwise'),
                shortcut: sc('edit.rotateLayerCcw'),
                onClick: () => handleQuickTransformLayer?.('rotate-ccw'),
              },
              {
                id: 'edit-rotate-layer-180',
                label: t('Rotate 180°'),
                onClick: () => handleQuickTransformLayer?.('rotate-180'),
              },
            ],
          },
          {
            id: 'edit-deselect',
            label: t('Deselect'),
            shortcut: sc('edit.deselect'),
            disabled: !hasOpenDocument || !selection,
            onClick: handleDeselect,
          },
          {
            id: 'edit-fill-sel',
            label: selection ? t('Fill Selection') : t('Fill Layer'),
            shortcut: sc('edit.fill'),
            disabled:
              !hasOpenDocument || !activeLayer || activeLayer.type !== 'raster' || Boolean(activeLayer.locked),
            onClick: handleFillSelectionColor,
          },
          {
            id: 'edit-tonal-correction',
            label: t('Tonal Correction'),
            disabled:
              !hasOpenDocument || !activeLayer || activeLayer.locked || activeLayer.type !== 'raster',
            submenu: [
              {
                id: 'edit-tonal-brightness-contrast',
                label: t('Brightness/Contrast...'),
                disabled:
                  !hasOpenDocument ||
                  !activeLayer ||
                  activeLayer.locked ||
                  activeLayer.type !== 'raster',
                onClick: () => handleOpenTonalModal('brightness-contrast'),
              },
              {
                id: 'edit-tonal-hue-saturation',
                label: t('Hue/Saturation/Luminosity...'),
                shortcut: sc('edit.hueSaturation'),
                disabled:
                  !hasOpenDocument ||
                  !activeLayer ||
                  activeLayer.locked ||
                  activeLayer.type !== 'raster',
                onClick: () => handleOpenTonalModal('hue-saturation'),
              },
              {
                id: 'edit-tonal-posterization',
                label: t('Posterization...'),
                disabled:
                  !hasOpenDocument ||
                  !activeLayer ||
                  activeLayer.locked ||
                  activeLayer.type !== 'raster',
                onClick: () => handleOpenTonalModal('posterization'),
              },
              {
                id: 'edit-tonal-reverse-gradient',
                label: t('Reverse Gradient'),
                shortcut: sc('edit.invertColors'),
                disabled:
                  !hasOpenDocument ||
                  !activeLayer ||
                  activeLayer.locked ||
                  activeLayer.type !== 'raster',
                onClick: handleApplyReverseGradient,
              },
              {
                id: 'edit-tonal-level-correction',
                label: t('Level Correction...'),
                disabled:
                  !hasOpenDocument ||
                  !activeLayer ||
                  activeLayer.locked ||
                  activeLayer.type !== 'raster',
                onClick: () => handleOpenTonalModal('level-correction'),
              },
              {
                id: 'edit-tonal-binarization',
                label: t('Binarization...'),
                disabled:
                  !hasOpenDocument ||
                  !activeLayer ||
                  activeLayer.locked ||
                  activeLayer.type !== 'raster',
                onClick: () => handleOpenTonalModal('binarization'),
              },
            ],
          },
          { id: 'edit-div-2', label: '', divider: true },
          {
            id: 'edit-resize-canvas',
            label: t('Resize Canvas...'),
            disabled: !hasOpenDocument,
            onClick: () => uiStoreActions.setResizeCanvasModalOpen(true),
          },
          {
            id: 'edit-crop-to-selection',
            label: t('Crop Canvas to Selection'),
            shortcut: sc('edit.cropToSelection'),
            disabled: !hasOpenDocument || !selection || !handleCropToSelection,
            onClick: () => handleCropToSelection?.(),
          },
          {
            id: 'edit-canvas-texture',
            label: t('Canvas Texture...'),
            disabled: !hasOpenDocument,
            onClick: () => uiStoreActions.setCanvasTextureModalOpen(true),
          },
          { id: 'edit-div-3', label: '', divider: true },
          {
            id: 'edit-search-commands',
            label: t('Search Commands...'),
            shortcut: searchCommandsShortcut,
            onClick: () => uiStoreActions.setSearchCommandsOpen(true),
          },
          {
            id: 'edit-settings',
            label: t('Settings...'),
            shortcut: sc('app.preferences'),
            onClick: () => uiStoreActions.setSettingsModalOpen(true),
          },
          {
            id: 'edit-touch-settings',
            label: t('Touch Gesture Settings...'),
            shortcut: sc('app.touchSettings'),
            onClick: () => uiStoreActions.setSettingsModalOpen(true, 'touch'),
          },
        ],
      },
      {
        id: 'select',
        label: t('Select'),
        items: [
          {
            id: 'select-all',
            label: t('Select All'),
            shortcut: sc('edit.selectAll'),
            disabled: !hasOpenDocument,
            onClick: handleSelectAll,
          },
          {
            id: 'select-deselect',
            label: t('Deselect'),
            shortcut: sc('edit.deselect'),
            disabled: !hasOpenDocument || !selection,
            onClick: handleDeselect,
          },
          {
            id: 'select-invert',
            label: t('Invert Selection'),
            shortcut: sc('edit.invertSelection'),
            disabled: !hasOpenDocument,
            onClick: handleInvertSelection,
          },
          { id: 'select-div-1', label: '', divider: true },
          {
            id: 'select-layer-pixels',
            label: t('Select Layer Pixels'),
            shortcut: sc('layer.selectPixels'),
            disabled:
              !hasOpenDocument ||
              !handleSelectLayerPixels ||
              !activeLayer ||
              isFolderLikeLayer(activeLayer) ||
              activeLayer.type === 'adjustment',
            onClick: () => handleSelectLayerPixels?.(),
          },
          { id: 'select-div-layer', label: '', divider: true },
          {
            id: 'select-expand',
            label: t('Expand Selection...'),
            disabled: !hasOpenDocument || !selection,
            onClick: () =>
              handlePromptSelectionAmount ? handlePromptSelectionAmount('expand') : handleExpandSelection(5),
          },
          {
            id: 'select-contract',
            label: t('Contract Selection...'),
            disabled: !hasOpenDocument || !selection,
            onClick: () =>
              handlePromptSelectionAmount
                ? handlePromptSelectionAmount('contract')
                : handleContractSelection(5),
          },
          {
            id: 'select-feather',
            label: t('Feather Selection...'),
            disabled: !hasOpenDocument || !selection,
            onClick: () =>
              handlePromptSelectionAmount ? handlePromptSelectionAmount('feather') : handleFeatherSelection(5),
          },
          { id: 'select-div-2', label: '', divider: true },
          {
            id: 'select-cut',
            label: t('Cut Selection'),
            shortcut: sc('edit.cut'),
            disabled: !hasOpenDocument || !selection,
            onClick: handleCutSelection,
          },
          {
            id: 'select-copy',
            label: t('Copy Selection'),
            shortcut: sc('edit.copy'),
            disabled: !hasOpenDocument || !selection,
            onClick: handleCopySelection,
          },
          {
            id: 'select-move-to-layer',
            label: t('Move Selection to New Layer'),
            shortcut: sc('edit.moveSelectionToNewLayer'),
            disabled: !hasOpenDocument || !selection,
            onClick: handleMoveSelectionToNewLayer,
          },
          { id: 'select-div-3', label: '', divider: true },
          {
            id: 'select-delete',
            label: t('Delete Selection'),
            shortcut: sc('edit.delete'),
            danger: true,
            disabled: !hasOpenDocument || !selection,
            onClick: handleClearSelection,
          },
          {
            id: 'select-delete-outside',
            label: t('Delete Outside Selection'),
            danger: true,
            disabled: !hasOpenDocument || !selection,
            onClick: handleDeleteOutsideSelection,
          },
          { id: 'select-div-4', label: '', divider: true },
          {
            id: 'select-transform',
            label: t('Transform Selection'),
            shortcut: sc('edit.transform'),
            disabled: !hasOpenDocument || !selection,
            onClick: () => handleStartTransform('affine'),
          },
          {
            id: 'select-crop',
            label: t('Crop Canvas to Selection'),
            shortcut: sc('edit.cropToSelection'),
            disabled: !hasOpenDocument || !selection || !handleCropToSelection,
            onClick: () => handleCropToSelection?.(),
          },
        ],
      },
      {
        id: 'layer',
        label: t('Layer'),
        items: [
          {
            id: 'layer-new-raster',
            label: t('New Raster Layer'),
            shortcut: sc('layer.newRaster'),
            disabled: !hasOpenDocument,
            onClick: () => handleAddLayer('raster'),
          },
          {
            id: 'layer-new-vector',
            label: t('New Vector Layer'),
            disabled: !hasOpenDocument,
            onClick: () => handleAddLayer('vector'),
          },
          {
            id: 'layer-new-folder',
            label: t('New Folder'),
            disabled: !hasOpenDocument,
            onClick: () => handleAddLayer('folder'),
          },
          {
            id: 'layer-new-screentone',
            label: t('New Screentone Layer...'),
            disabled: !hasOpenDocument || !handleFillScreentone,
            onClick: () => handleFillScreentone?.(),
          },
          {
            id: 'layer-new-3d',
            label: t('New 3D Reference Layer...'),
            disabled: !hasOpenDocument,
            onClick: () => {
              toolStoreActions.selectTool('3d');
              uiStoreActions.set3DLayerOpen(true);
            },
          },
          {
            id: 'layer-new-adjustment',
            label: t('New Adjustment Layer'),
            disabled: !hasOpenDocument,
            submenu: [
              ...ADJUSTMENT_TYPES.map((type) => ({
                id: `layer-adj-${type}`,
                label: td(`${ADJUSTMENT_LABELS[type]}...`),
                onClick: () => handleOpenAdjustmentModal(undefined, type),
              })),
            ],
          },
          {
            id: 'layer-mask-submenu',
            label: t('Layer Mask'),
            disabled: !hasOpenDocument || !activeLayer || activeLayer.type === 'folder',
            submenu: [
              {
                id: 'layer-mask-add',
                label: Boolean(activeLayer?.hasMask || activeLayer?.maskCanvas)
                  ? t('Mask Already Present')
                  : selection
                    ? t('Add Layer Mask from Selection')
                    : t('Add Layer Mask (Reveal All)'),
                disabled: Boolean(activeLayer?.hasMask || activeLayer?.maskCanvas),
                onClick: () => addLayerMask(activeLayerId),
              },
              {
                id: 'layer-mask-add-inverted',
                label: t('Add Inverted Layer Mask'),
                disabled: Boolean(activeLayer?.hasMask || activeLayer?.maskCanvas),
                onClick: () => addLayerMask(activeLayerId, { invert: true }),
              },
              {
                id: 'layer-mask-delete',
                label: t('Delete Layer Mask'),
                danger: true,
                disabled:
                  !Boolean(activeLayer?.hasMask || activeLayer?.maskCanvas) ||
                  isLayerEffectivelyLocked(layers, activeLayer?.id),
                onClick: () => removeLayerMask(activeLayerId),
              },
              {
                id: 'layer-mask-toggle',
                label:
                  activeLayer?.maskEnabled === false ? t('Enable Layer Mask') : t('Disable Layer Mask'),
                disabled: !Boolean(activeLayer?.hasMask || activeLayer?.maskCanvas),
                onClick: () => toggleLayerMask(activeLayerId),
              },
              {
                id: 'layer-mask-link',
                label:
                  activeLayer?.maskLinked === false
                    ? t('Link Mask to Layer')
                    : t('Unlink Mask from Layer'),
                disabled: !Boolean(activeLayer?.hasMask || activeLayer?.maskCanvas),
                onClick: () => toggleMaskLinked(activeLayerId),
              },
            ],
          },
          {
            id: 'layer-new-frame-folder',
            label: t('New Frame Border Folder'),
            disabled: !hasOpenDocument || !handleAddDefaultFrameFolder,
            onClick: () => handleAddDefaultFrameFolder?.(),
          },
          {
            id: 'layer-rasterize',
            label: t('Rasterize Layer'),
            disabled:
              !hasOpenDocument ||
              !activeLayer ||
              (activeLayer.type !== 'text' && activeLayer.type !== 'vector'),
            onClick: () => activeLayer && handleRasterizeLayer?.(activeLayer.id),
          },
          {
            id: 'layer-duplicate',
            label: t('Duplicate Layer'),
            shortcut: sc('layer.duplicate'),
            disabled: !hasOpenDocument || !activeLayer,
            onClick: () => duplicateLayer(activeLayerId),
          },
          {
            id: 'layer-merge-down',
            label: selectedLayerIds.length > 1 ? t('Merge Selected Layers') : t('Merge with Layer Below'),
            shortcut: sc('layer.mergeDown'),
            disabled:
              !hasOpenDocument ||
              (selectedLayerIds.length <= 1 &&
                (!activeLayer || activeLayer.type !== 'raster' || layers.length <= 1)),
            onClick: () => handleMergeDown(),
          },
          {
            id: 'layer-merge-visible-new',
            label: t('Merge Visible to New Layer'),
            shortcut: sc('layer.mergeVisibleToNew'),
            disabled: !hasOpenDocument || !handleMergeVisibleToNewLayer,
            onClick: () => handleMergeVisibleToNewLayer?.(),
          },
          {
            id: 'layer-merge-folder',
            label: t('Merge Folder'),
            disabled:
              !hasOpenDocument ||
              !activeLayer ||
              !isFolderLikeLayer(activeLayer) ||
              activeLayer.locked ||
              !handleMergeFolder,
            onClick: () => activeLayer && handleMergeFolder?.(activeLayer.id),
          },
          { id: 'layer-div-effects', label: '', divider: true },
          {
            id: 'layer-styles',
            label: t('Layer Style (Stroke, Shadow, Glow)...'),
            disabled:
              !hasOpenDocument ||
              !activeLayer ||
              isFolderLikeLayer(activeLayer) ||
              activeLayer.type === 'adjustment',
            onClick: () => handleOpenLayerStylesModal(activeLayerId),
          },
          {
            id: 'layer-toggle-tone',
            label: activeLayer?.toneEnabled
              ? t('Disable Screentone')
              : t('Enable Screentone'),
            disabled: !hasOpenDocument || !activeLayer || isFolderLikeLayer(activeLayer) || !toggleTone,
            onClick: () => toggleTone?.(activeLayerId),
          },
          {
            id: 'layer-toggle-tint',
            label: activeLayer?.layerColorEnabled
              ? t('Disable Layer Color (Tint)')
              : t('Enable Layer Color (Tint)'),
            disabled: !hasOpenDocument || !activeLayer || isFolderLikeLayer(activeLayer),
            onClick: () => toggleLayerColor(activeLayerId),
          },
          {
            id: 'layer-convert-submenu',
            label: t('Convert Expression Color'),
            disabled: !hasOpenDocument || !activeLayer || isFolderLikeLayer(activeLayer),
            submenu: [
              {
                id: 'layer-convert-color',
                label: t('Color (RGB)'),
                onClick: () => handleConvertLayer(activeLayerId, 'color'),
              },
              {
                id: 'layer-convert-gray',
                label: t('Gray (Grayscale)'),
                onClick: () => handleConvertLayer(activeLayerId, 'gray'),
              },
              {
                id: 'layer-convert-monochrome',
                label: t('Monochrome (1-bit B&W)'),
                onClick: () => handleConvertLayer(activeLayerId, 'monochrome'),
              },
            ],
          },
          { id: 'layer-div-ruler', label: '', divider: true },
          {
            id: 'layer-perspective-ruler',
            label: t('Perspective Ruler'),
            disabled: !hasOpenDocument,
            submenu: !perspectiveRuler
              ? [
                  {
                    id: 'layer-add-ruler-1p',
                    label: t('Add 1-Point Perspective Ruler'),
                    onClick: () => {
                      documentStoreActions.setPerspectiveRuler(
                        createDefaultPerspectiveRuler('1-point', dimensions)
                      );
                      showToast(t('1-Point Perspective Ruler added to canvas'));
                    },
                  },
                  {
                    id: 'layer-add-ruler-2p',
                    label: t('Add 2-Point Perspective Ruler'),
                    onClick: () => {
                      documentStoreActions.setPerspectiveRuler(
                        createDefaultPerspectiveRuler('2-point', dimensions)
                      );
                      showToast(t('2-Point Perspective Ruler added to canvas'));
                    },
                  },
                  {
                    id: 'layer-add-ruler-3p-birds',
                    label: t("Add 3-Point Perspective Ruler (Bird's-Eye)"),
                    onClick: () => {
                      documentStoreActions.setPerspectiveRuler(
                        createDefaultPerspectiveRuler('3-point', dimensions)
                      );
                      showToast(t("3-Point Perspective Ruler (Bird's-Eye) added to canvas"));
                    },
                  },
                  {
                    id: 'layer-add-ruler-3p-worms',
                    label: t("Add 3-Point Perspective Ruler (Worm's-Eye)"),
                    onClick: () => {
                      const base = createDefaultPerspectiveRuler('3-point', dimensions);
                      documentStoreActions.setPerspectiveRuler(
                        applyWormsEyePreset(base, dimensions)
                      );
                      showToast(t("3-Point Perspective Ruler (Worm's-Eye) added to canvas"));
                    },
                  },
                ]
              : [
                  {
                    id: 'layer-remove-ruler',
                    label: t('Remove Perspective Ruler from Canvas'),
                    danger: true,
                    onClick: () => {
                      documentStoreActions.setPerspectiveRuler(null);
                      showToast(t('Removed perspective ruler from canvas'));
                    },
                  },
                ],
          },
          { id: 'layer-div-arrange', label: '', divider: true },
          {
            id: 'layer-arrange-submenu',
            label: t('Arrange & Select Layers'),
            disabled: !hasOpenDocument || !activeLayer,
            submenu: [
              {
                id: 'layer-select-above',
                label: t('Select Upper Layer'),
                shortcut: sc('layer.selectAbove'),
                disabled: !handleSelectAdjacentLayer,
                onClick: () => handleSelectAdjacentLayer?.('up'),
              },
              {
                id: 'layer-select-below',
                label: t('Select Lower Layer'),
                shortcut: sc('layer.selectBelow'),
                disabled: !handleSelectAdjacentLayer,
                onClick: () => handleSelectAdjacentLayer?.('down'),
              },
              { id: 'layer-arrange-div', label: '', divider: true },
              {
                id: 'layer-move-up',
                label: t('Move Layer Up'),
                shortcut: sc('layer.moveUp'),
                disabled: !handleMoveActiveLayer,
                onClick: () => handleMoveActiveLayer?.('up'),
              },
              {
                id: 'layer-move-down',
                label: t('Move Layer Down'),
                shortcut: sc('layer.moveDown'),
                disabled: !handleMoveActiveLayer,
                onClick: () => handleMoveActiveLayer?.('down'),
              },
            ],
          },
          {
            id: 'layer-clipping',
            label: activeLayer?.clipped ? t('Release Clipping') : t('Clip to Layer Below'),
            shortcut: sc('layer.toggleClipping'),
            disabled: !hasOpenDocument || !activeLayer || !handleToggleActiveLayerProperty,
            onClick: () => handleToggleActiveLayerProperty?.('clipping'),
          },
          {
            id: 'layer-alpha-lock',
            label: activeLayer?.alphaLocked
              ? t('Unlock Transparent Pixels')
              : t('Lock Transparent Pixels'),
            shortcut: sc('layer.toggleAlphaLock'),
            disabled:
              !hasOpenDocument ||
              !activeLayer ||
              isFolderLikeLayer(activeLayer) ||
              !handleToggleActiveLayerProperty,
            onClick: () => handleToggleActiveLayerProperty?.('alphaLock'),
          },
          {
            id: 'layer-lock',
            label: activeLayer?.locked ? t('Unlock Layer') : t('Lock Layer'),
            shortcut: sc('layer.toggleLock'),
            disabled: !hasOpenDocument || !activeLayer || !handleToggleActiveLayerProperty,
            onClick: () => handleToggleActiveLayerProperty?.('lock'),
          },
          {
            id: 'layer-visibility',
            label: activeLayer && !activeLayer.visible ? t('Show Layer') : t('Hide Layer'),
            shortcut: sc('layer.toggleVisibility'),
            disabled: !hasOpenDocument || !activeLayer || !handleToggleActiveLayerProperty,
            onClick: () => handleToggleActiveLayerProperty?.('visibility'),
          },
          { id: 'layer-div-delete', label: '', divider: true },
          {
            id: 'layer-delete',
            label: t('Delete Layer'),
            shortcut: sc('layer.delete'),
            danger: true,
            disabled:
              !hasOpenDocument ||
              !activeLayer ||
              layers.length <= 1 ||
              areDeleteTargetsBlockedByLock(layers, selectedLayerIds, activeLayerId),
            onClick: () =>
              handleDeleteSelectedLayers
                ? handleDeleteSelectedLayers()
                : deleteLayer(activeLayerId),
          },
        ],
      },
      {
        id: 'filter',
        label: t('Filter'),
        items: [
          {
            id: 'filter-color-group',
            label: t('Color Adjustments'),
            disabled: isFilterDisabled,
            submenu: [
              {
                id: 'filter-levels',
                label: t('Levels...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenTonalModal('level-correction'),
              },
              {
                id: 'filter-tone-curve',
                label: t('Tone Curves...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('tone-curve'),
              },
              {
                id: 'filter-gradient-map',
                label: t('Gradient Map...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('gradient-map'),
              },
              {
                id: 'filter-color-balance',
                label: t('Color Balance...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('color-balance'),
              },
              {
                id: 'filter-hsl-adjust',
                label: t('HSV/HSL Adjustment...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('hsl-adjust'),
              },
              {
                id: 'filter-auto-contrast',
                label: t('Auto Contrast...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('auto-contrast'),
              },
              {
                id: 'filter-desaturate',
                label: t('Desaturate...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('desaturate'),
              },
              {
                id: 'filter-color-to-alpha',
                label: t('Color to Alpha...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('color-to-alpha'),
              },
            ],
          },
          {
            id: 'filter-blur-group',
            label: tc('filterGroup', 'Blur'),
            disabled: isFilterDisabled,
            submenu: [
              {
                id: 'filter-gaussian-blur',
                label: t('Gaussian Blur...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('gaussian-blur'),
              },
              {
                id: 'filter-motion-blur',
                label: t('Motion Blur...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('motion-blur'),
              },
            ],
          },
          {
            id: 'filter-sharpen-group',
            label: t('Sharpen'),
            disabled: isFilterDisabled,
            submenu: [
              {
                id: 'filter-sharpen',
                label: t('Sharpen...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('sharpen'),
              },
              {
                id: 'filter-unsharp-mask',
                label: t('Unsharp Mask...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('unsharp-mask'),
              },
            ],
          },
          {
            id: 'filter-artistic-group',
            label: t('Artistic'),
            disabled: isFilterDisabled,
            submenu: [
              {
                id: 'filter-halftone',
                label: t('Halftone...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('halftone'),
              },
              {
                id: 'filter-oil-paint',
                label: t('Oil Paint...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('oil-paint'),
              },
              {
                id: 'filter-pixelize',
                label: t('Pixelize...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('pixelize'),
              },
              {
                id: 'filter-reduce-colors',
                label: t('Reduce Colors...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('reduce-colors'),
              },
              {
                id: 'filter-film-grain',
                label: t('Film Grain...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('film-grain'),
              },
            ],
          },
          {
            id: 'filter-edges-group',
            label: t('Edges & Relief'),
            disabled: isFilterDisabled,
            submenu: [
              {
                id: 'filter-edge-detect',
                label: t('Edge Detection...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('edge-detect'),
              },
              {
                id: 'filter-emboss',
                label: t('Emboss...'),
                disabled: isFilterDisabled,
                onClick: () => handleOpenFilter('emboss'),
              },
            ],
          },
        ],
      },
      {
        id: 'ruler',
        label: t('Ruler'),
        items: [
          ...(!perspectiveRuler
            ? [
                {
                  id: 'ruler-add-1p',
                  label: t('Add 1-Point Perspective Ruler'),
                  disabled: !hasOpenDocument,
                  onClick: () => {
                    documentStoreActions.setPerspectiveRuler(
                      createDefaultPerspectiveRuler('1-point', dimensions)
                    );
                    showToast(t('1-Point Perspective Ruler added to canvas'));
                  },
                },
                {
                  id: 'ruler-add-2p',
                  label: t('Add 2-Point Perspective Ruler'),
                  disabled: !hasOpenDocument,
                  onClick: () => {
                    documentStoreActions.setPerspectiveRuler(
                      createDefaultPerspectiveRuler('2-point', dimensions)
                    );
                    showToast(t('2-Point Perspective Ruler added to canvas'));
                  },
                },
                {
                  id: 'ruler-add-3p-birds',
                  label: t("Add 3-Point Perspective Ruler (Bird's-Eye)"),
                  disabled: !hasOpenDocument,
                  onClick: () => {
                    documentStoreActions.setPerspectiveRuler(
                      createDefaultPerspectiveRuler('3-point', dimensions)
                    );
                    showToast(t("3-Point Perspective Ruler (Bird's-Eye) added to canvas"));
                  },
                },
                {
                  id: 'ruler-add-3p-worms',
                  label: t("Add 3-Point Perspective Ruler (Worm's-Eye)"),
                  disabled: !hasOpenDocument,
                  onClick: () => {
                    const base = createDefaultPerspectiveRuler('3-point', dimensions);
                    documentStoreActions.setPerspectiveRuler(
                      applyWormsEyePreset(base, dimensions)
                    );
                    showToast(t("3-Point Perspective Ruler (Worm's-Eye) added to canvas"));
                  },
                },
              ]
            : [
                {
                  id: 'ruler-toggle-visibility',
                  label: perspectiveRuler.enabled
                    ? t('Hide Perspective Ruler')
                    : t('Show Perspective Ruler'),
                  shortcut: sc('view.perspectiveRuler'),
                  disabled: !hasOpenDocument,
                  onClick: () =>
                    documentStoreActions.setPerspectiveRuler((prev) =>
                      prev ? { ...prev, enabled: !prev.enabled } : null
                    ),
                },
                {
                  id: 'ruler-toggle-snap',
                  label: perspectiveRuler.snapEnabled
                    ? t('Disable Snapping')
                    : t('Enable Snapping'),
                  shortcut: sc('view.perspectiveSnap'),
                  disabled: !hasOpenDocument,
                  onClick: () =>
                    documentStoreActions.setPerspectiveRuler((prev) =>
                      prev ? { ...prev, snapEnabled: !prev.snapEnabled } : null
                    ),
                },
                {
                  id: 'ruler-toggle-lock',
                  label: perspectiveRuler.locked
                    ? t('Unlock Handles (Edit Mode)')
                    : t('Lock Handles (Freeze for Inking)'),
                  disabled: !hasOpenDocument,
                  onClick: () =>
                    documentStoreActions.setPerspectiveRuler((prev) =>
                      prev ? { ...prev, locked: !prev.locked } : null
                    ),
                },
                {
                  id: 'ruler-line-count',
                  label: t('Guide Rays ({count} lines)', {
                    count: perspectiveRuler.guideRayCount || 6,
                  }),
                  disabled: !hasOpenDocument,
                  submenu: [2, 4, 6, 8, 12, 16].map((count) => ({
                    id: `ruler-rays-${count}`,
                    label: t('{count} Rays per VP', { count }),
                    checked: (perspectiveRuler.guideRayCount || 6) === count,
                    onClick: () =>
                      documentStoreActions.setPerspectiveRuler((prev) =>
                        prev ? { ...prev, guideRayCount: count } : null
                      ),
                  })),
                },
                {
                  id: 'ruler-presets',
                  label: t('Change Perspective Preset'),
                  disabled: !hasOpenDocument,
                  submenu: [
                    {
                      id: 'ruler-preset-1p',
                      label: t('1-Point Perspective (Center)'),
                      onClick: () => {
                        const next = createDefaultPerspectiveRuler('1-point', dimensions);
                        next.snapEnabled = perspectiveRuler.snapEnabled;
                        next.locked = perspectiveRuler.locked;
                        next.guideRayCount = perspectiveRuler.guideRayCount;
                        documentStoreActions.setPerspectiveRuler(next);
                      },
                    },
                    {
                      id: 'ruler-preset-2p',
                      label: t('2-Point Perspective (Wide Street)'),
                      onClick: () => {
                        const next = createDefaultPerspectiveRuler('2-point', dimensions);
                        next.snapEnabled = perspectiveRuler.snapEnabled;
                        next.locked = perspectiveRuler.locked;
                        next.guideRayCount = perspectiveRuler.guideRayCount;
                        documentStoreActions.setPerspectiveRuler(next);
                      },
                    },
                    {
                      id: 'ruler-preset-3p-birds',
                      label: t("3-Point Perspective (Bird's-Eye)"),
                      onClick: () => {
                        const next = createDefaultPerspectiveRuler('3-point', dimensions);
                        next.snapEnabled = perspectiveRuler.snapEnabled;
                        next.locked = perspectiveRuler.locked;
                        next.guideRayCount = perspectiveRuler.guideRayCount;
                        documentStoreActions.setPerspectiveRuler(next);
                      },
                    },
                    {
                      id: 'ruler-preset-3p-worms',
                      label: t("3-Point Perspective (Worm's-Eye)"),
                      onClick: () => {
                        const base = createDefaultPerspectiveRuler('3-point', dimensions);
                        base.guideRayCount = perspectiveRuler.guideRayCount;
                        documentStoreActions.setPerspectiveRuler(
                          applyWormsEyePreset(base, dimensions)
                        );
                      },
                    },
                  ],
                },
                { id: 'ruler-div-remove', label: '', divider: true },
                {
                  id: 'ruler-remove',
                  label: t('Remove Perspective Ruler from Canvas'),
                  danger: true,
                  disabled: !hasOpenDocument,
                  onClick: () => {
                    documentStoreActions.setPerspectiveRuler(null);
                    showToast(t('Removed perspective ruler from canvas'));
                  },
                },
              ]),
          { id: 'ruler-div-symmetry', label: '', divider: true },
          {
            id: 'ruler-symmetry-submenu',
            label: t('Symmetry Ruler'),
            checked: isSymmetryActive,
            disabled: !hasOpenDocument,
            submenu: [
              {
                id: 'ruler-symmetry-toggle',
                label: isSymmetryActive
                  ? t('Disable Symmetry Ruler')
                  : t('Enable Symmetry Ruler'),
                checked: isSymmetryActive,
                disabled: !hasOpenDocument,
                onClick: () => {
                  const next = updateSymmetryRuler({ enabled: !isSymmetryActive });
                  showToast(
                    next.enabled
                      ? t('Symmetry Ruler: ON ({mode})', { mode: next.mode })
                      : t('Symmetry Ruler: OFF')
                  );
                },
              },
              { id: 'ruler-symmetry-div-modes', label: '', divider: true },
              ...SYMMETRY_MODE_OPTIONS.map((opt) => ({
                id: `ruler-symmetry-mode-${opt.id}`,
                label: t(opt.label),
                checked: isSymmetryActive && symmetryRuler.mode === opt.id,
                disabled: !hasOpenDocument,
                onClick: () => {
                  updateSymmetryRuler({ mode: opt.id, enabled: true });
                  showToast(t('Symmetry Ruler: {mode}', { mode: t(opt.label) }));
                },
              })),
              { id: 'ruler-symmetry-div-options', label: '', divider: true },
              {
                id: 'ruler-symmetry-visible',
                label: t('Show Guide Lines'),
                checked: symmetryRuler.visible,
                disabled: !hasOpenDocument || !isSymmetryActive,
                onClick: () => updateSymmetryRuler({ visible: !symmetryRuler.visible }),
              },
              {
                id: 'ruler-symmetry-lock',
                label: symmetryRuler.locked
                  ? t('Unlock Handles (Move Center & Angle)')
                  : t('Lock Handles (Freeze Center & Angle)'),
                checked: Boolean(symmetryRuler.locked),
                disabled: !hasOpenDocument || !isSymmetryActive,
                onClick: () => updateSymmetryRuler({ locked: !symmetryRuler.locked }),
              },
              {
                id: 'ruler-symmetry-recenter',
                label: t('Recenter Axis (50%, 50%)'),
                disabled: !hasOpenDocument || !isSymmetryActive,
                onClick: () => {
                  updateSymmetryRuler({ centerX: 0.5, centerY: 0.5 });
                  showToast(t('Symmetry center reset to (50%, 50%)'));
                },
              },
            ],
          },
        ],
      },
      {
        id: 'view',
        label: t('View'),
        items: [
          {
            id: 'view-zoom-in',
            label: t('Zoom In'),
            shortcut: sc('view.zoomIn'),
            disabled: !hasOpenDocument,
            onClick: zoomIn,
          },
          {
            id: 'view-zoom-out',
            label: t('Zoom Out'),
            shortcut: sc('view.zoomOut'),
            disabled: !hasOpenDocument,
            onClick: zoomOut,
          },
          {
            id: 'view-reset-zoom',
            label: t('Reset Zoom & Center'),
            shortcut: sc('view.resetZoom'),
            disabled: !hasOpenDocument,
            onClick: resetZoomAndCenter,
          },
          {
            id: 'view-zoom-100',
            label: t('Reset Zoom to 100%'),
            shortcut: sc('view.zoomActualSize'),
            disabled: !hasOpenDocument,
            onClick: resetZoomTo100,
          },
          {
            id: 'view-rotate-left',
            label: t('Rotate View Left (15°)'),
            shortcut: sc('view.rotateLeft'),
            disabled: !hasOpenDocument || !rotateViewBy,
            onClick: () => rotateViewBy?.(-15),
          },
          {
            id: 'view-rotate-right',
            label: t('Rotate View Right (15°)'),
            shortcut: sc('view.rotateRight'),
            disabled: !hasOpenDocument || !rotateViewBy,
            onClick: () => rotateViewBy?.(15),
          },
          {
            id: 'view-reset-rotation',
            label: t('Reset Rotation'),
            shortcut: sc('view.resetRotation'),
            disabled: !hasOpenDocument,
            onClick: resetRotation,
          },
          { id: 'view-div-flip', label: '', divider: true },
          {
            id: 'view-flip-horizontal',
            label: t('Flip View Horizontal'),
            shortcut: sc('view.flipHorizontal'),
            checked: flipX,
            disabled: !hasOpenDocument,
            onClick: toggleFlipHorizontal,
          },
          {
            id: 'view-flip-vertical',
            label: t('Flip View Vertical'),
            shortcut: sc('view.flipVertical'),
            checked: flipY,
            disabled: !hasOpenDocument,
            onClick: toggleFlipVertical,
          },
          {
            id: 'view-reset-flip',
            label: t('Reset View Flip'),
            disabled: !hasOpenDocument || (!flipX && !flipY),
            onClick: resetViewFlip,
          },
          { id: 'view-div-value-check', label: '', divider: true },
          {
            id: 'view-value-check',
            label: t('Value Check (Live B/W)'),
            shortcut: sc('view.valueCheck'),
            checked: valueCheckEnabled,
            disabled: !hasOpenDocument,
            onClick: () => {
              const enabled = documentStoreActions.toggleValueCheck();
              showToast(enabled ? t('Value Check (Live B/W): ON') : t('Value Check (Live B/W): OFF'));
            },
          },
          {
            id: 'view-tone-area',
            label: t('Show Tone Area'),
            disabled: !hasOpenDocument,
            submenu: [
              {
                id: 'view-tone-area-off',
                label: t('Off'),
                checked: toneArea === 'off',
                onClick: () => uiStoreActions.setToneArea('off'),
              },
              {
                id: 'view-tone-area-selected',
                label: t('Selected Tone'),
                checked: toneArea === 'selected',
                onClick: () => uiStoreActions.setToneArea('selected'),
              },
              {
                id: 'view-tone-area-all',
                label: t('All Tones'),
                checked: toneArea === 'all',
                onClick: () => uiStoreActions.setToneArea('all'),
              },
            ],
          },
          {
            id: 'view-navigator-preview-mode',
            label: t('Navigator Preview Mode'),
            disabled: !hasOpenDocument,
            submenu: [
              {
                id: 'view-nav-mode-color',
                label: t('Color'),
                checked: navigatorPreviewMode === 'color',
                onClick: () => {
                  workspaceStoreActions.setNavigatorPreviewMode('color');
                  showToast(t('Navigator Preview: Color'));
                },
              },
              {
                id: 'view-nav-mode-bw',
                label: t('Live B/W Tone Preview'),
                checked: navigatorPreviewMode === 'bw',
                onClick: () => {
                  workspaceStoreActions.setNavigatorPreviewMode('bw');
                  showToast(t('Navigator Preview: Live B/W Tone'));
                },
              },
              {
                id: 'view-nav-mode-split',
                label: t('Split View (Color | B/W)'),
                shortcut: sc('view.navigatorValueMode'),
                checked: navigatorPreviewMode === 'split',
                onClick: () => {
                  workspaceStoreActions.setNavigatorPreviewMode('split');
                  showToast(t('Navigator Preview: Split View (Color | B/W)'));
                },
              },
            ],
          },
          { id: 'view-div-grid', label: '', divider: true },
          {
            id: 'view-grid-submenu',
            label: t('Grid'),
            checked: canvasGrid.enabled,
            disabled: !hasOpenDocument,
            submenu: [
              {
                id: 'view-grid-toggle',
                label: t('Show Grid'),
                shortcut: sc('view.grid'),
                checked: canvasGrid.enabled,
                onClick: () => updateCanvasGrid({ enabled: !canvasGrid.enabled }),
              },
              { id: 'view-grid-div-size', label: '', divider: true },
              ...CANVAS_GRID_SIZE_PRESETS.map((size) => ({
                id: `view-grid-size-${size}`,
                label: t('Grid Size: {size} px', { size }),
                checked: canvasGrid.size === size,
                onClick: () => updateCanvasGrid({ size, enabled: true }),
              })),
              { id: 'view-grid-div-subs', label: '', divider: true },
              ...CANVAS_GRID_SUBDIVISION_PRESETS.map((subdivisions) => ({
                id: `view-grid-subs-${subdivisions}`,
                label:
                  subdivisions === 1
                    ? t('No Subdivisions')
                    : t('Subdivisions: {count}', { count: subdivisions }),
                checked: canvasGrid.subdivisions === subdivisions,
                onClick: () => updateCanvasGrid({ subdivisions, enabled: true }),
              })),
            ],
          },
          {
            id: 'view-print-guides',
            label: t('Show Print Guides'),
            checked: showPrintGuides && hasProject,
            disabled: !hasProject,
            onClick: () => projectStoreActions.togglePrintGuides(),
          },
          {
            id: 'view-project-settings',
            label: t('Project Settings...'),
            disabled: !hasProject,
            onClick: () => uiStoreActions.setProjectSettingsModalOpen(true),
          },
          {
            id: 'view-page-previous',
            label: t('Previous Page'),
            shortcut: sc('page.previous'),
            disabled: !hasProject,
            onClick: () => void projectManager.stepPage(-1),
          },
          {
            id: 'view-page-next',
            label: t('Next Page'),
            shortcut: sc('page.next'),
            disabled: !hasProject,
            onClick: () => void projectManager.stepPage(1),
          },
          { id: 'view-div-ruler', label: '', divider: true },
          {
            id: 'view-straight-ruler',
            label: straightRuler?.enabled ? t('Hide Straight Ruler') : t('Straight Ruler'),
            shortcut: sc('view.straightRuler'),
            checked: Boolean(straightRuler?.enabled),
            disabled: !hasOpenDocument,
            onClick: () => {
              const next = documentStoreActions.toggleStraightRuler();
              showToast(next.enabled ? t('Straight Ruler: ON') : t('Straight Ruler: OFF'));
            },
          },
          {
            id: 'view-lock-straight-ruler',
            label: straightRuler?.locked ? t('Unlock Straight Ruler') : t('Lock Straight Ruler'),
            checked: Boolean(straightRuler?.locked),
            disabled: !hasOpenDocument || !straightRuler?.enabled,
            onClick: () =>
              documentStoreActions.setStraightRuler((prev) =>
                prev ? { ...prev, locked: !prev.locked } : null
              ),
          },
          {
            id: 'view-toggle-ruler',
            label: perspectiveRuler?.enabled
              ? t('Hide Perspective Ruler')
              : t('Show Perspective Ruler'),
            shortcut: sc('view.perspectiveRuler'),
            disabled: !hasOpenDocument || !perspectiveRuler,
            onClick: () =>
              documentStoreActions.setPerspectiveRuler((prev) =>
                prev ? { ...prev, enabled: !prev.enabled } : null
              ),
          },
          {
            id: 'view-toggle-snap',
            label: perspectiveRuler?.snapEnabled
              ? t('Disable Perspective Snapping')
              : t('Enable Perspective Snapping'),
            shortcut: sc('view.perspectiveSnap'),
            disabled: !hasOpenDocument || !perspectiveRuler,
            onClick: () =>
              documentStoreActions.setPerspectiveRuler((prev) =>
                prev ? { ...prev, snapEnabled: !prev.snapEnabled } : null
              ),
          },
          { id: 'view-div-soft-proof', label: '', divider: true },
          {
            id: 'view-proof-setup',
            label: t('Proof Setup'),
            disabled: !hasOpenDocument,
            submenu: (
              [
                {
                  id: 'proof-setup-us-web',
                  label: 'Working CMYK - U.S. Web Coated (SWOP) v2',
                  standard: 'us-web-coated-swop' as CmykStandard,
                },
                {
                  id: 'proof-setup-japan',
                  label: 'Japan Color 2001 Coated',
                  standard: 'japan-color-2001' as CmykStandard,
                },
                {
                  id: 'proof-setup-iso',
                  label: 'ISO Coated v2 (ECI)',
                  standard: 'iso-coated-v2' as CmykStandard,
                },
              ] as const
            ).map((opt) => ({
              id: opt.id,
              label: t(opt.label),
              checked: softProofSettings.standard === opt.standard,
              onClick: () => documentStoreActions.setProofStandard(opt.standard),
            })),
          },
          {
            id: 'view-proof-colors',
            label: t('Proof Colors'),
            shortcut: sc('view.softProof'),
            checked: softProofSettings.enabled,
            disabled: !hasOpenDocument,
            onClick: () => documentStoreActions.toggleSoftProof(),
          },
          {
            id: 'view-gamut-warning',
            label: t('Gamut Warning'),
            shortcut: sc('view.gamutWarning'),
            checked: softProofSettings.gamutWarning,
            disabled: !hasOpenDocument,
            onClick: () => documentStoreActions.toggleGamutWarning(),
          },
        ],
      },
      {
        id: 'animation',
        label: t('Animation'),
        items: [
          {
            id: 'anim-toggle-timeline',
            label: activeAnimationTimeline
              ? t('Hide Animation Timeline')
              : t('Show Animation Timeline'),
            shortcut: sc('anim.toggleTimeline'),
            disabled: !hasOpenDocument,
            onClick: () => {
              if (activeAnimationTimeline) {
                handleUpdateAnimationTimeline(null);
              } else {
                handleUpdateAnimationTimeline(createDefaultAnimationTimeline(layers));
              }
            },
          },
          {
            id: 'anim-new-cel',
            label: t('Add Cel at Playhead'),
            shortcut: sc('anim.addCel'),
            disabled: !hasOpenDocument || !activeAnimationTimeline,
            onClick: () => {
              if (activeAnimationTimeline) {
                handleAddAnimationCel(activeAnimationTimeline.currentFrame);
              }
            },
          },
          {
            id: 'anim-split-duplicate-submenu',
            label: t('Split / Duplicate Cel'),
            disabled: !hasOpenDocument || !activeAnimationTimeline || !celInsertAvail?.hasTargetSpan,
            submenu: [
              {
                id: 'anim-add-after',
                label: t('Add after'),
                disabled: !celInsertAvail?.canAddAfter,
                onClick: () => {
                  if (activeAnimationTimeline) {
                    handleAnimationCelAction?.('add-after', activeAnimationTimeline.currentFrame);
                  }
                },
              },
              {
                id: 'anim-add-split-halfway',
                label: t('Add split halfway'),
                disabled: !celInsertAvail?.canSplitHalfway,
                onClick: () => {
                  if (activeAnimationTimeline) {
                    handleAnimationCelAction?.(
                      'add-split-halfway',
                      activeAnimationTimeline.currentFrame
                    );
                  }
                },
              },
              {
                id: 'anim-add-split-current',
                label: t('Add split at current frame'),
                disabled: !celInsertAvail?.canSplitAtCurrentFrame,
                onClick: () => {
                  if (activeAnimationTimeline) {
                    handleAnimationCelAction?.(
                      'add-split-current',
                      activeAnimationTimeline.currentFrame
                    );
                  }
                },
              },
              { id: 'anim-split-div', label: '', divider: true },
              {
                id: 'anim-duplicate-after',
                label: t('Duplicate after'),
                disabled: !celInsertAvail?.canDuplicateAfter,
                onClick: () => {
                  if (activeAnimationTimeline) {
                    handleAnimationCelAction?.(
                      'duplicate-after',
                      activeAnimationTimeline.currentFrame
                    );
                  }
                },
              },
              {
                id: 'anim-duplicate-split-halfway',
                label: t('Duplicate split halfway'),
                disabled: !celInsertAvail?.canDuplicateSplitHalfway,
                onClick: () => {
                  if (activeAnimationTimeline) {
                    handleAnimationCelAction?.(
                      'duplicate-split-halfway',
                      activeAnimationTimeline.currentFrame
                    );
                  }
                },
              },
              {
                id: 'anim-duplicate-split-current',
                label: t('Duplicate split at current frame'),
                disabled: !celInsertAvail?.canDuplicateSplitAtCurrentFrame,
                onClick: () => {
                  if (activeAnimationTimeline) {
                    handleAnimationCelAction?.(
                      'duplicate-split-current',
                      activeAnimationTimeline.currentFrame
                    );
                  }
                },
              },
            ],
          },
          {
            id: 'anim-toggle-onion',
            label: activeAnimationTimeline?.onionSkin.enabled
              ? t('Disable Onion Skinning')
              : t('Enable Onion Skinning'),
            disabled: !hasOpenDocument || !activeAnimationTimeline,
            onClick: () => {
              if (activeAnimationTimeline) {
                handleUpdateAnimationTimeline({
                  ...activeAnimationTimeline,
                  onionSkin: {
                    ...activeAnimationTimeline.onionSkin,
                    enabled: !activeAnimationTimeline.onionSkin.enabled,
                  },
                });
              }
            },
          },
        ],
      },
      {
        id: 'window',
        label: t('Window'),
        items: [
          {
            id: 'window-workspace',
            label: t('Workspace'),
            submenu: [
              ...BUILT_IN_WORKSPACE_PRESET_IDS.map((preset) => ({
                id: `window-preset-${preset}`,
                label: td(WORKSPACE_PRESET_LABELS[preset]),
                checked: activePreset === preset && !activeSavedWorkspaceId,
                onClick: () => workspaceStoreActions.applyPreset(preset),
              })),
              ...(savedWorkspaces.length > 0
                ? [
                    { id: 'window-ws-div-saved', label: '', divider: true },
                    ...savedWorkspaces.map((ws) => ({
                      id: `window-saved-ws-${ws.id}`,
                      label: ws.name,
                      checked: activeSavedWorkspaceId === ws.id,
                      onClick: () => {
                        workspaceStoreActions.loadCustomWorkspace(ws.id);
                        showToast(t('Loaded workspace "{name}"', { name: ws.name }));
                      },
                    })),
                  ]
                : []),
              { id: 'window-ws-div-1', label: '', divider: true },
              {
                id: 'window-ws-left-handed',
                label: t('Left-Handed Workspace Mirror'),
                checked: leftHandedMode,
                onClick: () => {
                  const next = workspaceStoreActions.toggleLeftHandedMode();
                  showToast(
                    next ? t('Left-Handed Workspace Mirror: ON') : t('Left-Handed Workspace Mirror: OFF')
                  );
                },
              },
              {
                id: 'window-ws-save-custom',
                label: t('Register Current Layout as Custom'),
                onClick: () => {
                  workspaceStoreActions.saveAsCustomPreset();
                  showToast(t('Workspace saved to Custom preset'));
                },
              },
              {
                id: 'window-ws-reset',
                label: t('Reset Workspace'),
                onClick: () => {
                  workspaceStoreActions.resetWorkspace();
                  showToast(t('Workspace reset to preset defaults'));
                },
              },
            ],
          },
          {
            id: 'window-palette-locks',
            label: t('Palette Locks'),
            submenu: [
              {
                id: 'window-lock-all',
                label:
                  workspaceLocks.lockWidth && workspaceLocks.lockHeight && workspaceLocks.lockMove
                    ? t('Unlock All Palettes')
                    : t('Lock All Palettes'),
                checked:
                  workspaceLocks.lockWidth && workspaceLocks.lockHeight && workspaceLocks.lockMove,
                onClick: () => {
                  const locked = workspaceStoreActions.toggleLockAllWorkspace();
                  showToast(locked ? t('All palette locks: ON') : t('All palette locks: OFF'));
                },
              },
              { id: 'window-lock-div', label: '', divider: true },
              {
                id: 'window-lock-width',
                label: t('Lock Width'),
                checked: workspaceLocks.lockWidth,
                onClick: () => workspaceStoreActions.toggleWorkspaceLock('lockWidth'),
              },
              {
                id: 'window-lock-height',
                label: t('Lock Height'),
                checked: workspaceLocks.lockHeight,
                onClick: () => workspaceStoreActions.toggleWorkspaceLock('lockHeight'),
              },
              {
                id: 'window-lock-move',
                label: t('Lock Position / Move'),
                checked: workspaceLocks.lockMove,
                onClick: () => workspaceStoreActions.toggleWorkspaceLock('lockMove'),
              },
            ],
          },
          {
            id: 'window-toggle-palettes',
            label: palettesHidden ? t('Show Palettes') : t('Hide Palettes'),
            shortcut: sc('view.togglePalettes'),
            checked: !palettesHidden,
            onClick: () => workspaceStoreActions.togglePalettesHidden(),
          },
          {
            id: 'window-toggle-quick-brushes',
            label: t('Quick-Access Brush Panel'),
            shortcut: sc('view.toggleQuickBrushPanel'),
            checked: quickBrushPanelVisible,
            onClick: () => workspaceStoreActions.toggleQuickBrushPanelVisible(),
          },
          { id: 'window-div-palettes', label: '', divider: true },
          ...ALL_DOCK_PANEL_IDS.map((pid) => ({
            id: `window-panel-${pid}`,
            label: td(DOCK_PANEL_META[pid].title),
            shortcut: sc(getDockPanelCommandId(pid)),
            checked: visiblePanels.has(pid),
            onClick: () => workspaceStoreActions.togglePanelVisibility(pid),
          })),
          { id: 'window-div-bars', label: '', divider: true },
          {
            id: 'window-toggle-tool-options-bar',
            label: t('Contextual Tool Options Bar'),
            checked: showToolOptionsBar,
            onClick: () => workspaceStoreActions.setShowToolOptionsBar(!showToolOptionsBar),
          },
          {
            id: 'window-toggle-command-bar',
            label: t('Command Bar'),
            checked: showCommandBar,
            onClick: () => workspaceStoreActions.setShowCommandBar(!showCommandBar),
          },
          {
            id: 'window-toggle-doc-tabs',
            label: t('Document Tab Bar'),
            checked: showDocumentTabs,
            onClick: () => workspaceStoreActions.setShowDocumentTabs(!showDocumentTabs),
          },
          {
            id: 'window-toggle-status-bar',
            label: t('Status Bar'),
            checked: showStatusBar,
            onClick: () => workspaceStoreActions.setShowStatusBar(!showStatusBar),
          },
          { id: 'window-div-appearance', label: '', divider: true },
          ...(onOpenCollabModal
            ? [
                {
                  id: 'window-collab',
                  label: t('Collaborative Session'),
                  onClick: () => onOpenCollabModal(true),
                },
              ]
            : []),
          {
            id: 'window-appearance-studio',
            label: t('Appearance Studio...'),
            checked: isAppearanceStudioOpen,
            onClick: () => uiStoreActions.toggleAppearanceStudio(),
          },
        ],
      },
      {
        id: 'help',
        label: t('Help'),
        items: [
          ...(isTauriEnvironment()
            ? [
                {
                  id: 'help-check-updates',
                  label: t('Check for Updates...'),
                  onClick: () => {
                    updaterService.openUpdateModal();
                    const st = useUpdaterStore.getState().status;
                    if (st !== 'downloading' && st !== 'ready') {
                      void updaterService.checkForUpdates({ silent: false });
                    }
                  },
                },
                { id: 'help-div-1', label: '', divider: true },
              ]
            : []),
          ...COMMUNITY_LINKS.map((link) => ({
            id: `help-${link.id}`,
            label: td(link.menuLabel),
            icon: link.renderIcon(
              'w-3.5 h-3.5 text-ui-icon-muted group-hover:text-ui-primary transition-colors'
            ),
            href: link.url,
            onClick: () => {
              void openExternalUrl(link.url);
            },
          })),
          {
            id: 'help-issues',
            label: t('Report an Issue'),
            icon: (
              <Bug className="w-3.5 h-3.5 text-ui-icon-muted group-hover:text-ui-primary transition-colors" />
            ),
            href: GITHUB_ISSUES_URL,
            onClick: () => {
              void openExternalUrl(GITHUB_ISSUES_URL);
            },
          },
          { id: 'help-div-discord', label: '', divider: true },
          {
            id: 'help-about',
            label: t('About Ink Studio'),
            onClick: () => {
              uiStoreActions.setAboutModalOpen(true);
            },
          },
        ],
      },
    ],
    [
      activeAnimationTimeline,
      celInsertAvail,
      activeLayer,
      activeLayerId,
      activePreset,
      activeSavedWorkspaceId,
      addLayerMask,
      canvasGrid,
      hasProject,
      showPrintGuides,
      sc,
      handlePromptSelectionAmount,
      handleSelectLayerPixels,
      handleCropToSelection,
      handleQuickTransformLayer,
      handleMergeVisibleToNewLayer,
      handleSelectAdjacentLayer,
      handleMoveActiveLayer,
      handleToggleActiveLayerProperty,
      rotateViewBy,
      canRedo,
      canUndo,
      clearCanvas,
      deleteLayer,
      dimensions,
      duplicateLayer,
      flipX,
      flipY,
      handleAddAnimationCel,
      handleAnimationCelAction,
      handleAddDefaultFrameFolder,
      handleAddLayer,
      handleApplyReverseGradient,
      handleClearActiveLayer,
      handleClearSelection,
      handleContractSelection,
      handleConvertLayer,
      handleCopySelectedLayer,
      handleCopySelection,
      handleCutSelection,
      handleDeleteOutsideSelection,
      handleDeleteSelectedLayer,
      handleDeleteSelectedLayers,
      handleDeselect,
      handleExpandSelection,
      handleExportImage,
      handleFeatherSelection,
      handleFillScreentone,
      handleFillSelectionColor,
      handleInvertSelection,
      handleMergeDown,
      handleMergeFolder,
      selectedLayerIds,
      handleMoveSelectionToNewLayer,
      handleOpenAdjustmentModal,
      handleOpenFilter,
      handleOpenLayerStylesModal,
      handleOpenTonalModal,
      handlePasteSelectedLayer,
      handleRasterizeLayer,
      handleSave,
      handleSaveIncremental,
      handleSaveAs,
      handleSelectAll,
      handleStartTransform,
      handleToggleTimelapseRecording,
      handleTriggerImport3DFile,
      handleTriggerOpenFile,
      handleTriggerPasteFromFile,
      handleUndo,
      handleUpdateAnimationTimeline,
      hasOpenDocument,
      isAppearanceStudioOpen,
      isFilterDisabled,
      onOpenCollabModal,
      isSymmetryActive,
      isTimelapseRecording,
      layers,
      leftHandedMode,
      navigatorPreviewMode,
      palettesHidden,
      quickBrushPanelVisible,
      perspectiveRuler,
      savedWorkspaces,
      searchCommandsShortcut,
      straightRuler,
      symmetryRuler,
      updateSymmetryRuler,
      redo,
      removeLayerMask,
      resetRotation,
      resetViewFlip,
      resetZoomAndCenter,
      resetZoomTo100,
      selection,
      showCommandBar,
      showDocumentTabs,
      showStatusBar,
      showToolOptionsBar,
      showToast,
      softProofSettings.enabled,
      softProofSettings.gamutWarning,
      softProofSettings.standard,
      t,
      td,
      toggleFlipHorizontal,
      toggleFlipVertical,
      toggleLayerColor,
      toggleLayerMask,
      toggleMaskLinked,
      toggleTone,
      valueCheckEnabled,
      toneArea,
      visiblePanels,
      workspaceLocks,
      zoomIn,
      zoomOut,
    ]
  );
}
