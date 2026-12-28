import React, {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  useCallback,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Eye,
  EyeOff,
  Lock,
  Unlock,
  Plus,
  Trash2,
  Undo2,
  Redo2,
  Folder,
  FolderOpen,
  FolderPlus,
  ChevronRight,
  ChevronDown,
  Copy,
  Box,
  Compass,
  FileText,
  Link2,
  SlidersHorizontal,
  Frame,
  Type,
  Shield,
  Layers,
  Scaling,
  Search,
  Filter,
  Tag,
  X,
  Ban,
  Spline,
  ArrowUpToLine,
  ArrowDownToLine,
} from 'lucide-react';
import {
  HistoryItemMeta,
  LayerColorLabel,
  LayerItem,
  BlendMode,
  ToolType,
  CanvasColorMode,
  ExpressionColor,
  isFolderLikeLayer,
  isDedicatedToneLayer,
} from '../types/editor';
import { HalftoneDotShape } from '../utils/screentoneEngine';
import type { ToneLayerSettings } from '../types/editor';
import { ToneSettingsPanel } from './tone/ToneSettingsPanel';
import { BLEND_MODES } from '../utils/canvasUtils';
import { isBackgroundLayerId } from '../hooks/layerManager/layerTreeOps';
import {
  DEFAULT_LAYER_FILTER_CRITERIA,
  LAYER_COLOR_LABEL_PRESETS,
  LayerFilterCriteria,
  LayerKindFilter,
  filterLayerTree,
  getLayerColorLabelPreset,
} from '../utils/layerOrganization';
import {
  LayerTintSwatch,
  addLayerTintSwatch,
  isSameTintSwatchPair,
  loadLayerTintSwatches,
  removeLayerTintSwatch,
  saveLayerTintSwatches,
} from '../utils/layerTintSwatches';
import { ColorPanel } from './ColorPanel';
import { PdfLinkedLayerControls } from './PdfLinkedLayerControls';
import { notifyOccludersDirty } from './focus/focusHudUtils';
import { acquireWorkspaceInteractionLock } from '../utils/workspacePointerGuard';
import { positionContextMenu } from '../utils/contextMenuPosition';
import {
  useToolStore,
  toolStoreActions,
  useUiStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../stores';
import type { LayerThumbSize } from '../types/appearance';
import {
  HairlineTabs,
  IconButton,
  ScrubSlider,
  SectionDisclosure,
  SegmentedControl,
  ToggleSwitch,
} from './ui';
import { isImeComposing, useI18n } from '../i18n';
import { displayLayerName } from '../hooks/layerManager/layerTreeOps';
import { BackgroundColorPopover } from './BackgroundColorPopover';

interface RightSidebarColorSectionProps {
  colorMode: CanvasColorMode;
  containerWidth: number;
  containerHeight?: number;
  fullHeight?: boolean;
  primaryColor?: string;
  secondaryColor?: string;
  onPrimaryColorChange?: (color: string, commit?: boolean) => void;
  onSecondaryColorChange?: (color: string, commit?: boolean) => void;
  onSwapColors?: () => void;
  recentColors?: string[];
  currentTool?: ToolType;
  onSelectTool?: (tool: ToolType) => void;
}

export const RightSidebarColorSection: React.FC<RightSidebarColorSectionProps> = React.memo(
  ({
    colorMode,
    containerWidth,
    containerHeight,
    fullHeight = false,
    primaryColor: primaryProp,
    secondaryColor: secondaryProp,
    onPrimaryColorChange,
    onSecondaryColorChange,
    onSwapColors,
    recentColors: recentProp,
    currentTool: toolProp,
    onSelectTool,
  }) => {
    const storePrimary = useToolStore((s) => s.primaryColor);
    const storeSecondary = useToolStore((s) => s.secondaryColor);
    const storeRecent = useToolStore((s) => s.recentColors);
    const storeTool = useToolStore((s) => s.tool);

    return (
      <section
        className={
          fullHeight
            ? 'h-full w-full overflow-hidden bg-ui-panel'
            : 'h-[28%] max-h-[30%] shrink-0 overflow-hidden bg-ui-panel'
        }
      >
        <ColorPanel
          primaryColor={primaryProp ?? storePrimary}
          secondaryColor={secondaryProp ?? storeSecondary}
          onPrimaryColorChange={
            onPrimaryColorChange ??
            ((color, commit) => toolStoreActions.setPrimaryColor(color, commit, colorMode))
          }
          onSecondaryColorChange={
            onSecondaryColorChange ??
            ((color, commit) => toolStoreActions.setSecondaryColor(color, commit, colorMode))
          }
          onSwapColors={onSwapColors ?? (() => toolStoreActions.swapColors(colorMode))}
          colorMode={colorMode}
          currentTool={toolProp ?? storeTool}
          onSelectTool={onSelectTool ?? ((t) => toolStoreActions.selectTool(t))}
          recentColors={recentProp ?? storeRecent}
          containerWidth={containerWidth}
          containerHeight={containerHeight}
        />
      </section>
    );
  }
);
RightSidebarColorSection.displayName = 'RightSidebarColorSection';

export interface RightSidebarProps {
  primaryColor?: string;
  secondaryColor?: string;
  onPrimaryColorChange?: (color: string, commit?: boolean) => void;
  onSecondaryColorChange?: (color: string, commit?: boolean) => void;
  onSwapColors?: () => void;
  recentColors?: string[];
  historyList: HistoryItemMeta[];
  historyIndex: number;
  onJumpToHistory: (index: number) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  layers: LayerItem[];
  activeLayerId: string;
  selectedLayerIds?: string[];
  onSelectLayer: (id: string) => void;
  onToggleLayerSelection?: (id: string, isShift: boolean, isCtrl: boolean) => void;
  onGroupSelectedLayers?: () => void;
  onDeleteSelectedLayers?: () => void;
  onAddLayer: (type?: 'raster' | 'folder' | 'vector') => void;
  onOpen3DLayer?: () => void;
  onDuplicateLayer: (id: string) => void;
  onDeleteLayer: (id: string) => void;
  onToggleVisibility: (id: string) => void;
  soloLayerId?: string | null;
  onSoloLayer?: (id: string) => void;
  onExitSoloLayer?: () => void;
  onSetLayerColorLabel?: (id: string, colorLabel: LayerColorLabel) => void;
  onSetBackgroundColor?: (id: string, color: string) => void;
  onSetOpacity: (id: string, opacity: number) => void;
  onSetBlendMode: (id: string, blendMode: BlendMode, options?: { preview?: boolean }) => void;
  onToggleLock: (id: string) => void;
  onToggleOwnerLock?: (id: string) => void;
  isCollabActive?: boolean;
  onToggleAlphaLock?: (id: string) => void;
  onToggleClipping?: (id: string) => void;
  onToggleCollapse: (id: string) => void;
  onRenameLayer: (id: string, name: string) => void;
  onMoveLayer?: (id: string, direction: 'up' | 'down') => void;
  onMoveLayerToFolder: (id: string, targetFolderId: string | null) => void;
  activeEditTarget?: 'layer' | 'mask';
  onSelectEditTarget?: (target: 'layer' | 'mask') => void;
  onAddLayerMask?: (layerId: string, options?: { invert?: boolean }) => void;
  onRemoveLayerMask?: (layerId: string, apply?: boolean) => void;
  onToggleLayerMask?: (layerId: string) => void;
  onToggleMaskLinked?: (layerId: string) => void;
  onOpenAdjustmentModal?: (
    layerId?: string,
    initialType?: 'curves' | 'gradient-map' | 'levels' | 'color-balance'
  ) => void;
  onOpenLayerStylesModal?: (layerId: string) => void;
  onEditVectorLayer?: (layer: LayerItem) => void;
  onRasterizeLayer?: (layerId: string) => void;
  onMergeFolder?: (folderId: string) => void;
  /** Merges the active layer into the raster layer below it. */
  onMergeDown?: (targetLayerId?: string) => void;
  /** Selection from a layer's opaque pixels (Ctrl+Click thumbnail; +Shift add, +Alt subtract). */
  onSelectLayerPixels?: (layerId: string, mode: 'replace' | 'add' | 'subtract' | 'intersect') => void;
  onTransformLayer?: () => void;
  onReorderLayers?: (draggedId: string, targetId: string, position: 'above' | 'below' | 'inside') => void;
  onToggleReferenceLayer?: (id: string) => void;
  onToggleTone?: (id: string) => void;
  onSetToneFrequency?: (id: string, frequency: number) => void;
  onSetToneAngle?: (id: string, angle: number) => void;
  onSetToneDotShape?: (id: string, dotShape: HalftoneDotShape) => void;
  onSetToneSettings?: (id: string, patch: ToneLayerSettings) => void;
  onSetToneDensity?: (id: string, density: number) => void;
  onSetToneDensityType?: (id: string, densityType: 'specified' | 'image') => void;
  onCreateToneLayer?: () => void;
  onToggleLayerColor?: (id: string) => void;
  onSetLayerColor?: (id: string, color: string) => void;
  onSetLayerSubColor?: (id: string, color: string) => void;
  onSetLayerExpressionColor?: (id: string, mode: ExpressionColor) => void;
  onSetLayerMonoThreshold?: (id: string, threshold: number) => void;
  onSetLayerMonoExpressMode?: (id: string, expressBlack: boolean, expressWhite: boolean) => void;
  onApplyExpressionColor?: (id: string) => void;
  onApplyLayerColor?: (id: string) => void;
  /** TASK-214 — patches a `pdf-linked` layer's PdfLinkedMeta (crop/page/renderBg). */
  onUpdatePdfLinkedLayer?: (
    layerId: string,
    patch: Partial<import('../types/editor').PdfLinkedMeta>
  ) => void;
  /** TASK-214 — creates a new `pdf-linked` layer from the notebook's PDF source. */
  onAddPdfLinkedLayer?: () => void;
  /** TASK-214 — page count of the referenced PDF source (clamps pageIndex). */
  pdfSourcePageCount?: number;
  width?: number;
  onWidthChange?: (newWidth: number) => void;
  colorMode?: CanvasColorMode;
  currentTool?: ToolType;
  onSelectTool?: (tool: ToolType) => void;
  hasOpenDocument?: boolean;
  onNewCanvas?: () => void;
  onOpenFile?: () => void;
  hideColorPanel?: boolean;
  dockedMode?: 'full' | 'layers' | 'history';
  externalFileDropIndicator?: {
    active: boolean;
    targetLayerId?: string;
    position?: 'above' | 'below' | 'inside';
  } | null;
}

const ClipToLayerIcon: React.FC<{ className?: string }> = ({ className = 'w-3 h-3' }) => (
  <svg viewBox="0 0 16 16" fill="currentColor" className={className}>
    <path d="M3 2v6a2 2 0 0 0 2 2h4.5v2.5L14 9l-4.5-3.5V8H5V2H3z" />
  </svg>
);

const ClipConnectorIcon: React.FC<{ className?: string }> = ({ className = 'w-3 h-3' }) => (
  <svg viewBox="0 0 12 12" fill="none" className={className} aria-hidden="true">
    <path
      d="M2.5 1.5V7.5H9.5M7.5 5.5L9.5 7.5L7.5 9.5"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const LayerMaskIcon: React.FC<{ className?: string }> = ({ className = 'w-3 h-3' }) => (
  <svg viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
    <rect x="2" y="2.5" width="12" height="11" rx="1.75" stroke="currentColor" strokeWidth="1.35" />
    <circle cx="8" cy="8" r="2.75" fill="currentColor" />
  </svg>
);

const AlphaLockIcon: React.FC<{ className?: string }> = ({ className = 'w-3 h-3' }) => (
  <svg viewBox="0 0 16 16" className={className} fill="none">
    <rect x="1.5" y="1.5" width="13" height="13" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
    <rect x="2.5" y="2.5" width="5.5" height="5.5" fill="currentColor" opacity="0.35" />
    <rect x="8" y="8" width="5.5" height="5.5" fill="currentColor" opacity="0.35" />
    <rect x="5.5" y="7.5" width="5" height="4.5" rx="1" fill="currentColor" />
    <path d="M6.5 7.5V6a1.5 1.5 0 0 1 3 0v1.5" stroke="currentColor" strokeWidth="1.2" />
  </svg>
);

const BLEND_MODE_LABELS = new Map<BlendMode, string>(
  BLEND_MODES.map((m) => [m.value, m.label])
);

const LAYER_THUMB_METRICS: Record<
  LayerThumbSize,
  {
    thumbPx: number;
    maskPx: number;
    rowPadClass: string;
    folderRowPadClass: string;
    iconClass: string;
    /** Full-row-height visibility eye hit target (negative margins cancel the row padding) */
    eyeHitClass: string;
    eyeIconClass: string;
    alwaysShowSubMeta: boolean;
  }
> = {
  compact: {
    thumbPx: 24,
    maskPx: 20,
    rowPadClass: 'py-0.5 px-1.5 gap-1.5',
    folderRowPadClass: 'py-1 px-1.5 gap-1.5',
    iconClass: 'w-3 h-3',
    eyeHitClass: 'w-6 -my-0.5 -ml-1',
    eyeIconClass: 'w-3.5 h-3.5',
    alwaysShowSubMeta: false,
  },
  standard: {
    thumbPx: 34,
    maskPx: 26,
    rowPadClass: 'py-1 px-1.5 gap-1.5',
    folderRowPadClass: 'py-1.5 px-1.5 gap-1.5',
    iconClass: 'w-3.5 h-3.5',
    eyeHitClass: 'w-7 -my-1 -ml-1',
    eyeIconClass: 'w-4 h-4',
    alwaysShowSubMeta: false,
  },
  large: {
    thumbPx: 46,
    maskPx: 34,
    rowPadClass: 'py-1.5 px-2 gap-2',
    folderRowPadClass: 'py-2 px-2 gap-2',
    iconClass: 'w-4 h-4',
    eyeHitClass: 'w-8 -my-1.5 -ml-1.5',
    eyeIconClass: 'w-[18px] h-[18px]',
    alwaysShowSubMeta: true,
  },
};

export const RightSidebar: React.FC<RightSidebarProps> = React.memo(({
  primaryColor,
  secondaryColor,
  onPrimaryColorChange,
  onSecondaryColorChange,
  onSwapColors,
  recentColors,
  colorMode = 'color',
  currentTool,
  onSelectTool,
  historyList,
  historyIndex,
  onJumpToHistory,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  layers,
  activeLayerId,
  selectedLayerIds,
  onSelectLayer,
  onToggleLayerSelection,
  onGroupSelectedLayers,
  onDeleteSelectedLayers,
  onAddLayer,
  onOpen3DLayer,
  onDuplicateLayer,
  onDeleteLayer,
  onToggleVisibility,
  soloLayerId = null,
  onSoloLayer,
  onExitSoloLayer,
  onSetLayerColorLabel,
  onSetBackgroundColor,
  onSetOpacity,
  onSetBlendMode,
  onToggleLock,
  onToggleOwnerLock,
  isCollabActive = false,
  onToggleAlphaLock,
  onToggleClipping,
  onToggleCollapse,
  onRenameLayer,
  onMoveLayer,
  onReorderLayers,
  activeEditTarget = 'layer',
  onSelectEditTarget,
  onAddLayerMask,
  onRemoveLayerMask,
  onToggleLayerMask,
  onToggleMaskLinked,
  onOpenAdjustmentModal,
  onOpenLayerStylesModal,
  onEditVectorLayer,
  onRasterizeLayer,
  onMergeFolder,
  onMergeDown,
  onSelectLayerPixels,
  onTransformLayer,
  onToggleReferenceLayer,
  onToggleTone,
  onSetToneFrequency,
  onSetToneAngle,
  onSetToneDotShape,
  onSetToneSettings,
  onSetToneDensity,
  onCreateToneLayer,
  onToggleLayerColor,
  onSetLayerColor,
  onSetLayerSubColor,
  onSetLayerExpressionColor,
  onSetLayerMonoThreshold,
  onSetLayerMonoExpressMode,
  onApplyExpressionColor,
  onApplyLayerColor,
  onUpdatePdfLinkedLayer,
  onAddPdfLinkedLayer,
  pdfSourcePageCount,
  width = 176,
  onWidthChange,
  hasOpenDocument = true,
  onNewCanvas,
  onOpenFile,
  hideColorPanel = false,
  dockedMode = 'full',
  externalFileDropIndicator = null,
}) => {
  const { t, tc, td } = useI18n();
  const [bottomTab, setBottomTab] = useState<'layers' | 'history'>(
    dockedMode === 'history' ? 'history' : 'layers'
  );
  const effectiveTab: 'layers' | 'history' =
    dockedMode === 'layers' ? 'layers' : dockedMode === 'history' ? 'history' : bottomTab;
  const isDockedSingle = dockedMode !== 'full';
  const [editingLayerId, setEditingLayerId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState<string>('');
  const [draggedLayerId, setDraggedLayerId] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{
    id: string;
    position: 'above' | 'below' | 'inside';
  } | null>(null);

  // Tucked collapsible accordions for advanced layer settings
  const [isExpressionAccordionOpen, setIsExpressionAccordionOpen] = useState(false);
  const [isEffectsAccordionOpen, setIsEffectsAccordionOpen] = useState(false);

  // Layer Organization: Search/Filter state + active-layer color label popover
  const [layerFilter, setLayerFilter] = useState<LayerFilterCriteria>(
    DEFAULT_LAYER_FILTER_CRITERIA
  );
  const [isFilterStripOpen, setIsFilterStripOpen] = useState(false);
  const [isColorLabelPickerOpen, setIsColorLabelPickerOpen] = useState(false);
  const [colorLabelPopoverPos, setColorLabelPopoverPos] = useState<{ top: number; left: number }>({
    top: 80,
    left: 80,
  });
  const colorLabelPickerRef = useRef<HTMLDivElement>(null);
  const colorLabelPopoverRef = useRef<HTMLDivElement>(null);

  const [contextMenu, setContextMenu] = useState<{ layerId: string; x: number; y: number } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [actionBarMenu, setActionBarMenu] = useState<{ x: number; y: number } | null>(null);
  const actionBarMenuRef = useRef<HTMLDivElement>(null);
  const [bgColorPicker, setBgColorPicker] = useState<{
    layerId: string;
    x: number;
    y: number;
  } | null>(null);

  const [layerTintSwatches, setLayerTintSwatches] = useState<LayerTintSwatch[]>(() =>
    loadLayerTintSwatches()
  );

  const handleAddLayerTintSwatch = useCallback((mainColor: string, subColor: string) => {
    setLayerTintSwatches((prev) => {
      const next = addLayerTintSwatch(prev, mainColor, subColor);
      if (next.length !== prev.length) {
        saveLayerTintSwatches(next);
      }
      return next;
    });
  }, []);

  const handleRemoveLayerTintSwatch = useCallback((swatchId: string) => {
    setLayerTintSwatches((prev) => {
      const next = removeLayerTintSwatch(prev, swatchId);
      saveLayerTintSwatches(next);
      return next;
    });
  }, []);

  // Custom accessible Blend Mode popover with live canvas hover preview & mouse-wheel cycling
  const [blendMenuOpen, setBlendMenuOpen] = useState(false);
  const [blendMenuPos, setBlendMenuPos] = useState<{ top: number; left: number; width: number }>({
    top: 80,
    left: 80,
    width: 148,
  });
  const blendTriggerRef = useRef<HTMLButtonElement>(null);
  const blendPopoverRef = useRef<HTMLDivElement>(null);
  const blendPreviewOriginRef = useRef<{
    layerId: string;
    originalMode: BlendMode;
    currentMode: BlendMode;
    committed: boolean;
  } | null>(null);

  // Click-and-drag visibility eye-rail swipe state
  const layersRef = useRef(layers);
  layersRef.current = layers;
  const onToggleVisibilityRef = useRef(onToggleVisibility);
  onToggleVisibilityRef.current = onToggleVisibility;
  const onSetBlendModeRef = useRef(onSetBlendMode);
  onSetBlendModeRef.current = onSetBlendMode;

  const eyeSwipeRef = useRef<{
    active: boolean;
    targetVisible: boolean;
    visitedIds: Set<string>;
    cleanup: (() => void) | null;
  }>({
    active: false,
    targetVisible: false,
    visitedIds: new Set(),
    cleanup: null,
  });
  const eyeSwipeSuppressClickRef = useRef(false);

  const applyEyeSwipeToLayer = useCallback((layerId: string) => {
    const swipe = eyeSwipeRef.current;
    if (!swipe.active || swipe.visitedIds.has(layerId)) return;
    swipe.visitedIds.add(layerId);
    const target = layersRef.current.find((l) => l.id === layerId);
    if (target && target.visible !== swipe.targetVisible) {
      onToggleVisibilityRef.current(target.id);
    }
  }, []);

  const endEyeSwipe = useCallback(() => {
    const swipe = eyeSwipeRef.current;
    if (!swipe.active && !swipe.cleanup) return;
    swipe.active = false;
    swipe.visitedIds.clear();
    const cleanup = swipe.cleanup;
    swipe.cleanup = null;
    cleanup?.();
    if (eyeSwipeSuppressClickRef.current) {
      setTimeout(() => {
        eyeSwipeSuppressClickRef.current = false;
      }, 0);
    }
  }, []);

  const startEyeSwipe = useCallback(
    (initialLayerId: string, targetVisible: boolean) => {
      endEyeSwipe();
      const releaseLock = acquireWorkspaceInteractionLock('layer-eye-swipe');
      const handlePointerMove = (ev: PointerEvent) => {
        if (!eyeSwipeRef.current.active || typeof document === 'undefined') return;
        const hit =
          typeof document.elementFromPoint === 'function'
            ? (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)
            : null;
        const eyeEl = hit?.closest?.('[data-eye-layer-id]') as HTMLElement | null;
        const hitLayerId = eyeEl?.getAttribute?.('data-eye-layer-id');
        if (hitLayerId) {
          applyEyeSwipeToLayer(hitLayerId);
        }
      };
      const handleEnd = () => {
        endEyeSwipe();
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handleEnd);
        window.removeEventListener('pointercancel', handleEnd);
        window.removeEventListener('blur', handleEnd);
        releaseLock();
      };
      eyeSwipeRef.current = {
        active: true,
        targetVisible,
        visitedIds: new Set([initialLayerId]),
        cleanup,
      };
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handleEnd);
      window.addEventListener('pointercancel', handleEnd);
      window.addEventListener('blur', handleEnd);
    },
    [applyEyeSwipeToLayer, endEyeSwipe]
  );

  const closeBlendMenu = useCallback((revertIfUncommitted = true) => {
    const origin = blendPreviewOriginRef.current;
    blendPreviewOriginRef.current = null;
    if (
      revertIfUncommitted &&
      origin &&
      !origin.committed &&
      origin.currentMode !== origin.originalMode
    ) {
      onSetBlendModeRef.current(origin.layerId, origin.originalMode, { preview: true });
    }
    setBlendMenuOpen(false);
  }, []);

  const computeBlendMenuPos = useCallback(() => {
    if (typeof window === 'undefined') return { top: 80, left: 80, width: 148 };
    const btn = blendTriggerRef.current;
    if (!btn) return { top: 80, left: 80, width: 148 };
    const rect = btn.getBoundingClientRect();
    const menuWidth = Math.max(148, Math.round(rect.width));
    const estHeight = 264;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(8, Math.min(vw - menuWidth - 8, Math.round(rect.left)));
    let top = Math.round(rect.bottom + 4);
    if (top + estHeight > vh - 8) {
      top = Math.max(8, Math.round(rect.top - estHeight - 4));
    }
    return { top, left, width: menuWidth };
  }, []);

  useEffect(() => {
    notifyOccludersDirty();
    return () => notifyOccludersDirty();
  }, [
    Boolean(contextMenu),
    Boolean(actionBarMenu),
    isColorLabelPickerOpen,
    colorLabelPopoverPos.left,
    colorLabelPopoverPos.top,
    blendMenuOpen,
    Boolean(bgColorPicker),
  ]);

  useEffect(() => {
    if (!blendMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (blendTriggerRef.current?.contains(target) || blendPopoverRef.current?.contains(target)) {
        return;
      }
      closeBlendMenu(true);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeBlendMenu(true);
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('pointerdown', handleOutside);
      window.removeEventListener('keydown', handleKey);
    };
  }, [blendMenuOpen, closeBlendMenu]);

  useEffect(() => {
    return () => {
      endEyeSwipe();
      const origin = blendPreviewOriginRef.current;
      blendPreviewOriginRef.current = null;
      if (origin && !origin.committed && origin.currentMode !== origin.originalMode) {
        onSetBlendModeRef.current(origin.layerId, origin.originalMode, { preview: true });
      }
    };
  }, [endEyeSwipe]);

  const computeColorLabelPopoverPos = useCallback(() => {
    if (typeof window === 'undefined') return { top: 80, left: 80 };
    const trigger = colorLabelPickerRef.current;
    if (!trigger) return { top: 80, left: 80 };
    const rect = trigger.getBoundingClientRect();
    const popRect = colorLabelPopoverRef.current?.getBoundingClientRect();
    const estWidth = LAYER_COLOR_LABEL_PRESETS.length * 20 + 16;
    const width = popRect && popRect.width > 0 ? Math.ceil(popRect.width) : estWidth;
    const height = popRect && popRect.height > 0 ? Math.ceil(popRect.height) : 30;
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(
      margin,
      Math.min(Math.round(rect.left), Math.max(margin, vw - width - margin))
    );
    let top = Math.round(rect.bottom + 4);
    if (top + height > vh - margin) {
      top = Math.max(margin, Math.round(rect.top - height - 4));
    }
    return { top, left };
  }, []);

  useLayoutEffect(() => {
    if (!isColorLabelPickerOpen) return;
    const syncPos = () => {
      const next = computeColorLabelPopoverPos();
      setColorLabelPopoverPos((prev) =>
        prev.top === next.top && prev.left === next.left ? prev : next
      );
    };
    syncPos();
    window.addEventListener('resize', syncPos);
    window.addEventListener('scroll', syncPos, true);
    return () => {
      window.removeEventListener('resize', syncPos);
      window.removeEventListener('scroll', syncPos, true);
    };
  }, [isColorLabelPickerOpen, computeColorLabelPopoverPos]);

  useEffect(() => {
    if (!isColorLabelPickerOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (colorLabelPickerRef.current && !colorLabelPickerRef.current.contains(e.target as Node)) {
        setIsColorLabelPickerOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') setIsColorLabelPickerOpen(false);
    };
    window.addEventListener('pointerdown', handleOutside);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('pointerdown', handleOutside);
      window.removeEventListener('keydown', handleKey);
    };
  }, [isColorLabelPickerOpen]);

  useEffect(() => {
    if (!contextMenu) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('pointerdown', handleOutsideClick);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handleOutsideClick);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [contextMenu]);

  // No dependency list: the menu's size follows the layer it shows, so re-measure on every render.
  useLayoutEffect(() => {
    if (!contextMenu) return;
    const place = () => {
      if (contextMenuRef.current) {
        positionContextMenu(contextMenuRef.current, contextMenu.x, contextMenu.y);
      }
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  });

  useEffect(() => {
    if (!actionBarMenu) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (actionBarMenuRef.current && !actionBarMenuRef.current.contains(e.target as Node)) {
        setActionBarMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') setActionBarMenu(null);
    };
    window.addEventListener('pointerdown', handleOutsideClick);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handleOutsideClick);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [actionBarMenu]);

  useLayoutEffect(() => {
    if (!actionBarMenu || !actionBarMenuRef.current) return;
    positionContextMenu(actionBarMenuRef.current, actionBarMenu.x, actionBarMenu.y);
  }, [actionBarMenu]);

  const [isResizing, setIsResizing] = useState(false);
  const startXRef = useRef(0);
  const startWidthRef = useRef(width);
  const resizeHandleRef = useRef<HTMLDivElement>(null);
  const resizePointerIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isResizing) return;
    const releaseLock = acquireWorkspaceInteractionLock('right-sidebar-resize');
    const handlePointerMove = (e: PointerEvent) => {
      const delta = startXRef.current - e.clientX;
      const newWidth = Math.max(164, Math.min(360, Math.round(startWidthRef.current + delta)));
      onWidthChange?.(newWidth);
    };
    const handleEndResize = () => setIsResizing(false);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handleEndResize);
    window.addEventListener('pointercancel', handleEndResize);
    window.addEventListener('blur', handleEndResize);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handleEndResize);
      window.removeEventListener('pointercancel', handleEndResize);
      window.removeEventListener('blur', handleEndResize);
      const handleEl = resizeHandleRef.current;
      const pid = resizePointerIdRef.current;
      resizePointerIdRef.current = null;
      if (handleEl && pid !== null) {
        try {
          if (handleEl.hasPointerCapture?.(pid)) {
            handleEl.releasePointerCapture?.(pid);
          }
        } catch {
          // Ignore release failures on detached elements
        }
      }
      releaseLock();
    };
  }, [isResizing, onWidthChange]);

  const layerThumbSize = useUiStore(
    (s) => s.appSettings.appearance.layerThumbSize ?? 'standard'
  );
  const density = useUiStore((s) => s.appSettings.appearance.density ?? 'balanced');
  const layerActionBarPosition = useWorkspaceStore((s) => s.layerActionBarPosition);
  const thumbMetrics = LAYER_THUMB_METRICS[layerThumbSize] ?? LAYER_THUMB_METRICS.standard;

  const activeLayer = hasOpenDocument ? layers.find((l) => l.id === activeLayerId) || layers[0] : undefined;

  // Close and cleanly revert any uncommitted blend mode preview if activeLayer changes
  useEffect(() => {
    if (!blendMenuOpen) return;
    const origin = blendPreviewOriginRef.current;
    if (origin && origin.layerId !== activeLayer?.id) {
      closeBlendMenu(true);
    }
  }, [activeLayer?.id, blendMenuOpen, closeBlendMenu]);
  const activeLayerColorPreset = getLayerColorLabelPreset(activeLayer?.colorLabel);
  const soloedLayer = useMemo(
    () => (soloLayerId ? layers.find((l) => l.id === soloLayerId) ?? null : null),
    [layers, soloLayerId]
  );
  const filterResult = useMemo(() => filterLayerTree(layers, layerFilter), [layers, layerFilter]);
  const hasSecondaryFilter = layerFilter.colorLabel !== 'all' || layerFilter.kind !== 'all';
  const resetLayerFilter = () => {
    setLayerFilter(DEFAULT_LAYER_FILTER_CRITERIA);
  };
  const safeHistoryList = Array.isArray(historyList) ? historyList : [];
  const activeLayerHasMask = Boolean(
    activeLayer &&
      (activeLayer.hasMask ||
        activeLayer.maskCanvas ||
        activeLayer.maskEnabled !== undefined ||
        activeLayer.maskThumbnailUrl)
  );
  const activeLayerCanHaveMask = Boolean(activeLayer && !isFolderLikeLayer(activeLayer));
  const activeLayerCanHaveStyles = Boolean(
    activeLayer && !isFolderLikeLayer(activeLayer) && activeLayer.type !== 'adjustment'
  );

  // Build ancestor depth + collapsed visibility map for nested folder trees
  const layerMapById = new Map(layers.map((l) => [l.id, l]));
  const getLayerTreeInfo = (layer: LayerItem): { depth: number; hiddenByAncestor: boolean } => {
    let depth = 0;
    let hiddenByAncestor = false;
    let curParentId = layer.parentId;
    const seen = new Set<string>([layer.id]);
    while (curParentId && !seen.has(curParentId)) {
      seen.add(curParentId);
      const parent = layerMapById.get(curParentId);
      if (!parent) break;
      depth += 1;
      if (parent.collapsed) hiddenByAncestor = true;
      curParentId = parent.parentId;
    }
    return { depth, hiddenByAncestor };
  };

  const startRename = (layer: LayerItem) => {
    setEditingLayerId(layer.id);
    setEditingName(layer.name);
  };

  const finishRename = () => {
    if (editingLayerId && editingName.trim()) {
      onRenameLayer(editingLayerId, editingName.trim());
    }
    setEditingLayerId(null);
  };

  const layerListContainerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ active: boolean; layerId: string | null; startX: number; startY: number }>({
    active: false,
    layerId: null,
    startX: 0,
    startY: 0,
  });
  const dropIndicatorRef = useRef<{ id: string; position: 'above' | 'below' | 'inside' } | null>(null);
  const justDraggedRef = useRef<boolean>(false);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
  }, []);

  const handleLayerPointerDown = (e: React.PointerEvent<HTMLDivElement>, layerId: string) => {
    if (e.button !== 0 || e.isPrimary === false || editingLayerId !== null || filterResult.isActive) {
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, select, textarea, [data-no-drag]')) return;

    activeDragCleanupRef.current?.();
    activeDragCleanupRef.current = null;

    const rowEl = e.currentTarget;
    const pointerId = e.pointerId;
    const sawPrimaryButtonDown = typeof e.buttons === 'number' && (e.buttons & 1) !== 0;
    const releaseLock = acquireWorkspaceInteractionLock('layer-reorder-drag');

    dragRef.current = { active: false, layerId, startX: e.clientX, startY: e.clientY };
    dropIndicatorRef.current = null;
    let cleanedUp = false;

    const matchesPointer = (evt: Event): boolean => {
      const evId = (evt as PointerEvent).pointerId;
      if (typeof evId !== 'number' || typeof pointerId !== 'number') return true;
      return evId === pointerId;
    };

    const findTargetLayerRow = (clientX: number, clientY: number): HTMLElement | null => {
      if (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function') {
        const hovered = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
        const directRow = hovered?.closest?.('[data-layer-id]') as HTMLElement | null;
        if (directRow) return directRow;
      }

      const container = layerListContainerRef.current;
      if (!container || typeof container.getBoundingClientRect !== 'function') return null;
      const cRect = container.getBoundingClientRect();
      if (
        cRect.width <= 0 ||
        cRect.height <= 0 ||
        clientX < cRect.left - 32 ||
        clientX > cRect.right + 32 ||
        clientY < cRect.top - 16 ||
        clientY > cRect.bottom + 16
      ) {
        return null;
      }

      const rowNodes = container.querySelectorAll?.('[data-layer-id]');
      if (!rowNodes || rowNodes.length === 0) return null;

      let bestRow: HTMLElement | null = null;
      let bestDist = Infinity;
      for (let i = 0; i < rowNodes.length; i++) {
        const candidate = rowNodes[i] as HTMLElement;
        if (typeof candidate.getBoundingClientRect !== 'function') continue;
        const rect = candidate.getBoundingClientRect();
        if (rect.height <= 0) continue;
        if (clientY >= rect.top && clientY <= rect.bottom) {
          return candidate;
        }
        const dist = clientY < rect.top ? rect.top - clientY : clientY - rect.bottom;
        if (dist < bestDist) {
          bestDist = dist;
          bestRow = candidate;
        }
      }
      return bestRow;
    };

    let autoScrollTimer: number | null = null;
    const stopAutoScroll = () => {
      if (autoScrollTimer !== null) {
        window.clearInterval(autoScrollTimer);
        autoScrollTimer = null;
      }
    };

    const cleanupListeners = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('blur', handleWindowAbort);
      window.removeEventListener('keydown', handleKeyDown);
      try {
        if (typeof pointerId === 'number' && rowEl.hasPointerCapture?.(pointerId)) {
          rowEl.releasePointerCapture?.(pointerId);
        }
      } catch {
        // Ignore release failures on detached rows
      }
      stopAutoScroll();
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      if (activeDragCleanupRef.current === cleanupListeners) {
        activeDragCleanupRef.current = null;
      }
      releaseLock();
    };

    const resetDragState = () => {
      dragRef.current = { active: false, layerId: null, startX: 0, startY: 0 };
      dropIndicatorRef.current = null;
      setDraggedLayerId(null);
      setDropIndicator(null);
    };

    const finishDrag = () => {
      const wasActive = dragRef.current.active;
      const currentIndicator = dropIndicatorRef.current;
      cleanupListeners();

      if (wasActive) {
        justDraggedRef.current = true;
        setTimeout(() => {
          justDraggedRef.current = false;
        }, 100);

        const draggedIds =
          selectedLayerIds && selectedLayerIds.includes(layerId) ? selectedLayerIds : [layerId];
        if (currentIndicator && !draggedIds.includes(currentIndicator.id) && onReorderLayers) {
          onReorderLayers(layerId, currentIndicator.id, currentIndicator.position);
        }
      }

      resetDragState();
    };

    const cancelDrag = () => {
      cleanupListeners();
      resetDragState();
    };

    const handlePointerMove = (moveEvt: PointerEvent) => {
      if (!matchesPointer(moveEvt)) return;

      // If contact ended and pen/mouse is now hovering (e.g. missed pointerup on stylus lift), finish cleanly.
      if (sawPrimaryButtonDown && typeof moveEvt.buttons === 'number' && (moveEvt.buttons & 1) === 0) {
        finishDrag();
        return;
      }

      const dx = moveEvt.clientX - dragRef.current.startX;
      const dy = moveEvt.clientY - dragRef.current.startY;

      if (!dragRef.current.active) {
        if (dx * dx + dy * dy >= 16) {
          dragRef.current.active = true;
          try {
            if (typeof pointerId === 'number') {
              rowEl.setPointerCapture?.(pointerId);
            }
          } catch {
            // Ignore synthetic or unavailable pointer capture
          }
          setDraggedLayerId(layerId);
          document.body.style.userSelect = 'none';
          document.body.style.cursor = 'grabbing';
        } else {
          return;
        }
      }

      moveEvt.preventDefault?.();

      const container = layerListContainerRef.current;
      if (container) {
        const cRect = container.getBoundingClientRect();
        const topDist = moveEvt.clientY - cRect.top;
        const bottomDist = cRect.bottom - moveEvt.clientY;
        const inHorizontalBand =
          moveEvt.clientX >= cRect.left - 32 && moveEvt.clientX <= cRect.right + 32;
        stopAutoScroll();
        if (inHorizontalBand && topDist < 32 && topDist > -30 && container.scrollTop > 0) {
          autoScrollTimer = window.setInterval(() => {
            container.scrollTop -= 7;
          }, 16);
        } else if (
          inHorizontalBand &&
          bottomDist < 32 &&
          bottomDist > -30 &&
          container.scrollTop + container.clientHeight < container.scrollHeight
        ) {
          autoScrollTimer = window.setInterval(() => {
            container.scrollTop += 7;
          }, 16);
        }
      }

      const row = findTargetLayerRow(moveEvt.clientX, moveEvt.clientY);
      if (!row) {
        if (dropIndicatorRef.current) {
          dropIndicatorRef.current = null;
          setDropIndicator(null);
        }
        return;
      }

      const draggedIds =
        selectedLayerIds && selectedLayerIds.includes(layerId) ? selectedLayerIds : [layerId];
      const targetId = row.dataset?.layerId ?? row.getAttribute?.('data-layer-id') ?? undefined;
      if (!targetId || draggedIds.includes(targetId)) {
        if (dropIndicatorRef.current) {
          dropIndicatorRef.current = null;
          setDropIndicator(null);
        }
        return;
      }

      const currentLayers = layersRef.current;
      const targetLayer = currentLayers.find((l) => l.id === targetId);
      if (!targetLayer) return;

      let isDescendant = false;
      for (const dId of draggedIds) {
        const draggedItem = currentLayers.find((l) => l.id === dId);
        if (isFolderLikeLayer(draggedItem)) {
          let curr: LayerItem | undefined = targetLayer;
          while (curr) {
            if (curr.id === dId) {
              isDescendant = true;
              break;
            }
            curr = currentLayers.find((l) => l.id === curr?.parentId);
          }
        }
        if (isDescendant) break;
      }
      if (isDescendant) return;

      const rect = row.getBoundingClientRect();
      const yRatio = Math.max(0, Math.min(1, (moveEvt.clientY - rect.top) / Math.max(1, rect.height)));
      let position: 'above' | 'below' | 'inside';
      if (isFolderLikeLayer(targetLayer)) {
        position = yRatio > 0.25 && yRatio < 0.75 ? 'inside' : yRatio <= 0.25 ? 'above' : 'below';
      } else {
        position = yRatio <= 0.5 ? 'above' : 'below';
      }

      const nextIndicator = { id: targetId, position };
      dropIndicatorRef.current = nextIndicator;
      setDropIndicator(nextIndicator);
    };

    const handlePointerCancel = (cancelEvt: PointerEvent) => {
      if (!matchesPointer(cancelEvt)) return;
      cancelDrag();
    };

    const handlePointerUp = (upEvt: PointerEvent) => {
      if (!matchesPointer(upEvt)) return;
      finishDrag();
    };

    const handleWindowAbort = () => {
      cancelDrag();
    };

    const handleKeyDown = (keyEvt: KeyboardEvent) => {
      if (keyEvt.key === 'Escape' && dragRef.current.active) {
        keyEvt.preventDefault();
        keyEvt.stopPropagation();
        cancelDrag();
      }
    };

    activeDragCleanupRef.current = cleanupListeners;
    window.addEventListener('pointermove', handlePointerMove, { passive: false });
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('blur', handleWindowAbort);
    window.addEventListener('keydown', handleKeyDown);
  };

  const layerActionBarNode = (
    <div
      data-testid="layers-action-bar"
      data-position={layerActionBarPosition}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setActionBarMenu({ x: e.clientX, y: e.clientY });
      }}
      className={`shrink-0 px-1.5 py-1 ${
        layerActionBarPosition === 'top' ? 'border-b' : 'border-t'
      } border-ui-subtle bg-ui-header flex items-center justify-between gap-1`}
    >
      <div className="flex items-center gap-0.5">
        <IconButton
          size="xs"
          onClick={() => onAddLayer('raster')}
          title={t('New Layer (Ctrl+Shift+N)')}
          icon={<Plus className="w-3.5 h-3.5" />}
        />
        <IconButton
          size="xs"
          onClick={() => {
            if (onGroupSelectedLayers && selectedLayerIds && selectedLayerIds.length > 1) {
              onGroupSelectedLayers();
            } else {
              onAddLayer('folder');
            }
          }}
          title={t('New Folder / Group (Ctrl+G)')}
          icon={<FolderPlus className="w-3 h-3" />}
        />
        {(onAddLayerMask || onToggleLayerMask) && (
          <IconButton
            size="xs"
            disabled={!activeLayerCanHaveMask}
            active={Boolean(activeLayerHasMask && activeLayer?.maskEnabled !== false)}
            onClick={(e) => {
              if (!activeLayer) return;
              if (activeLayerHasMask) {
                onToggleLayerMask?.(activeLayer.id);
              } else {
                onAddLayerMask?.(activeLayer.id, { invert: e.altKey });
              }
            }}
            title={
              activeLayerHasMask
                ? activeLayer?.maskEnabled === false
                  ? t('Enable Layer Mask')
                  : t('Toggle Layer Mask')
                : t('Add Layer Mask (Alt+click to invert)')
            }
            icon={<LayerMaskIcon className="w-3 h-3" />}
          />
        )}
        {onOpenAdjustmentModal && (
          <IconButton
            size="xs"
            onClick={() => onOpenAdjustmentModal(undefined, 'curves')}
            title={t('New Adjustment Layer')}
            icon={<SlidersHorizontal className="w-3 h-3" />}
          />
        )}
        {onOpenLayerStylesModal && (
          <IconButton
            size="xs"
            disabled={!activeLayerCanHaveStyles}
            onClick={() => activeLayer && onOpenLayerStylesModal(activeLayer.id)}
            title={t('Layer Styles (fx)')}
            label="fx"
            className="px-1 font-ui-mono"
          />
        )}
      </div>

      <div className="flex items-center gap-0.5">
        {activeLayer && (
          <IconButton
            size="xs"
            onClick={() => onDuplicateLayer(activeLayer.id)}
            title={t('Duplicate Layer (Ctrl+J)')}
            icon={<Copy className="w-3 h-3" />}
          />
        )}
        <IconButton
          size="xs"
          variant="danger"
          disabled={!activeLayer}
          onClick={() => {
            if (onDeleteSelectedLayers && selectedLayerIds && selectedLayerIds.length > 1) {
              onDeleteSelectedLayers();
            } else if (activeLayerId) {
              onDeleteLayer(activeLayerId);
            }
          }}
          title={t('Delete Layer')}
          icon={<Trash2 className="w-3 h-3" />}
        />
        <IconButton
          size="xs"
          data-testid="layers-action-bar-position-toggle"
          onClick={() => workspaceStoreActions.toggleLayerActionBarPosition()}
          title={
            layerActionBarPosition === 'top'
              ? t('Move Layer Bar to Bottom')
              : t('Move Layer Bar to Top')
          }
          icon={
            layerActionBarPosition === 'top' ? (
              <ArrowDownToLine className="w-3 h-3" />
            ) : (
              <ArrowUpToLine className="w-3 h-3" />
            )
          }
        />
      </div>
    </div>
  );

  return (
    <aside
      style={isDockedSingle ? undefined : { width }}
      className={
        isDockedSingle
          ? 'relative w-full h-full bg-ui-panel flex flex-col text-ui-primary text-xs select-none overflow-hidden min-h-0'
          : 'relative bg-ui-void flex flex-col gap-px text-ui-primary text-xs select-none z-10 shrink-0 overflow-hidden'
      }
    >
      {/* Left Resize Seam */}
      {!isDockedSingle && (
        <div
          ref={resizeHandleRef}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            resizePointerIdRef.current = e.pointerId;
            try {
              e.currentTarget.setPointerCapture?.(e.pointerId);
            } catch {
              // Ignore synthetic events
            }
            setIsResizing(true);
            startXRef.current = e.clientX;
            startWidthRef.current = width;
          }}
          onLostPointerCapture={() => setIsResizing(false)}
          title={t('Resize sidebar')}
          className="absolute left-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-ui-accent/40 transition-colors z-30 touch-none"
        />
      )}

      {/* 1. Compact Color Wheel (<= 30% of sidebar height) - isolated store subscriber */}
      {!hideColorPanel && !isDockedSingle && (
        <RightSidebarColorSection
          colorMode={colorMode}
          containerWidth={width}
          primaryColor={primaryColor}
          secondaryColor={secondaryColor}
          onPrimaryColorChange={onPrimaryColorChange}
          onSecondaryColorChange={onSecondaryColorChange}
          onSwapColors={onSwapColors}
          recentColors={recentColors}
          currentTool={currentTool}
          onSelectTool={onSelectTool}
        />
      )}

      {/* 2. Spacious Layers / History Panel */}
      <section
        data-testid="layers-panel-section"
        data-layer-thumb-size={layerThumbSize}
        data-density={density}
        data-drop-zone={effectiveTab === 'layers' && hasOpenDocument ? 'layers' : undefined}
        className={`relative flex-1 ${isDockedSingle ? 'min-h-0' : 'min-h-[70%]'} flex flex-col bg-ui-panel overflow-hidden`}
      >
        {/* Header Bar: Layers / History Switch + Count Readout */}
        <div className="h-7 px-1.5 flex items-center justify-between shrink-0 border-b border-ui-subtle bg-ui-header">
          {isDockedSingle ? (
            <span className="text-[10px] uppercase tracking-[0.06em] text-ui-muted font-medium tabular-nums px-1">
              {effectiveTab === 'layers'
                ? filterResult.isActive
                  ? t('{match}/{total} Layers', {
                      match: filterResult.matchCount,
                      total: layers.length,
                    })
                  : t('{count} Layers', { count: layers.length })
                : t('{count} Steps', { count: safeHistoryList.length })}
            </span>
          ) : (
            <HairlineTabs<'layers' | 'history'>
              size="xs"
              bordered={false}
              aria-label={t('Layers and History')}
              value={effectiveTab}
              onChange={setBottomTab}
              tabs={[
                { value: 'layers', label: t('Layers') },
                { value: 'history', label: t('History') },
              ]}
            />
          )}

          {effectiveTab === 'layers' && hasOpenDocument && !isDockedSingle && (
            <span className="text-[9.5px] font-ui-mono tabular-nums text-ui-muted px-1">
              {filterResult.isActive ? `${filterResult.matchCount}/${layers.length}` : layers.length}
            </span>
          )}

          {effectiveTab === 'history' && (
            <div className="flex items-center gap-0.5">
              <IconButton
                size="xs"
                onClick={onUndo}
                disabled={!hasOpenDocument || !canUndo}
                title={t('Undo')}
                icon={<Undo2 className="w-3 h-3" />}
              />
              <IconButton
                size="xs"
                onClick={onRedo}
                disabled={!hasOpenDocument || !canRedo}
                title={t('Redo')}
                icon={<Redo2 className="w-3 h-3" />}
              />
            </div>
          )}
        </div>

        {/* Layers Content */}
        {effectiveTab === 'layers' ? (
          <div className="flex-1 flex flex-col overflow-hidden min-h-0">
            {!hasOpenDocument ? (
              <div className="flex-1 flex flex-col items-center justify-center p-4 text-center text-ui-muted">
                <p className="text-[11px] mb-2">{t('No canvas open')}</p>
                <div className="flex items-center gap-1.5">
                  {onNewCanvas && (
                    <button
                      type="button"
                      onClick={onNewCanvas}
                      className="px-2.5 py-1 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[11px] text-ui-primary transition-colors cursor-pointer"
                    >
                      {t('New')}
                    </button>
                  )}
                  {onOpenFile && (
                    <button
                      type="button"
                      onClick={onOpenFile}
                      className="px-2.5 py-1 rounded-ui-sm bg-ui-input hover:bg-ui-control-hover border border-ui-subtle text-[11px] text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer"
                    >
                      {tc('action', 'Open')}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <>
                {layerActionBarPosition === 'top' && layerActionBarNode}

                {/* Sticky Layer Properties Header: Blend Mode + Opacity + Quick Flags Strip */}
                {activeLayer && (
                  <div
                    data-testid="layers-sticky-header"
                    className="px-2 py-1.5 space-y-1.5 shrink-0 bg-ui-panel border-b border-ui-subtle"
                  >
                    {/* Row 1: Custom Accessible Blend Mode Popover (live hover preview + wheel cycling) + Opacity */}
                    <div className="flex items-center gap-1.5">
                      {(() => {
                        const currentBlendEntry =
                          BLEND_MODES.find((m) => m.value === activeLayer.blendMode) ??
                          BLEND_MODES[0];
                        const stepBlendMode = (delta: number, previewOnly = false) => {
                          const origin = blendPreviewOriginRef.current;
                          const baseMode =
                            previewOnly && origin && origin.layerId === activeLayer.id
                              ? origin.currentMode
                              : activeLayer.blendMode;
                          const curIdx = BLEND_MODES.findIndex((m) => m.value === baseMode);
                          const safeIdx = curIdx >= 0 ? curIdx : 0;
                          const nextIdx = Math.max(
                            0,
                            Math.min(BLEND_MODES.length - 1, safeIdx + delta)
                          );
                          const nextMode = BLEND_MODES[nextIdx];
                          if (!nextMode || nextMode.value === baseMode) return;
                          if (previewOnly) {
                            onSetBlendMode(activeLayer.id, nextMode.value, { preview: true });
                          } else {
                            onSetBlendMode(activeLayer.id, nextMode.value);
                          }
                          if (origin && origin.layerId === activeLayer.id) {
                            if (previewOnly) {
                              origin.currentMode = nextMode.value;
                            } else {
                              origin.originalMode = nextMode.value;
                              origin.currentMode = nextMode.value;
                              origin.committed = true;
                            }
                          }
                        };
                        return (
                          <>
                            <button
                              ref={blendTriggerRef}
                              type="button"
                              role="combobox"
                              aria-haspopup="listbox"
                              aria-expanded={blendMenuOpen}
                              aria-label={t('Blend Mode')}
                              data-testid="layer-blend-mode-trigger"
                              data-blend-mode={activeLayer.blendMode}
                              onClick={() => {
                                if (blendMenuOpen) {
                                  closeBlendMenu(true);
                                } else {
                                  blendPreviewOriginRef.current = {
                                    layerId: activeLayer.id,
                                    originalMode: activeLayer.blendMode,
                                    currentMode: activeLayer.blendMode,
                                    committed: false,
                                  };
                                  setBlendMenuPos(computeBlendMenuPos());
                                  setBlendMenuOpen(true);
                                }
                              }}
                              onWheel={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                stepBlendMode(e.deltaY > 0 ? 1 : -1, false);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'ArrowDown') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  stepBlendMode(1, blendMenuOpen);
                                } else if (e.key === 'ArrowUp') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  stepBlendMode(-1, blendMenuOpen);
                                } else if ((e.key === 'Enter' || e.key === ' ') && blendMenuOpen) {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  const origin = blendPreviewOriginRef.current;
                                  if (origin) {
                                    origin.committed = true;
                                    if (origin.currentMode !== origin.originalMode) {
                                      onSetBlendMode(origin.layerId, origin.currentMode);
                                    }
                                  }
                                  closeBlendMenu(false);
                                  blendTriggerRef.current?.blur?.();
                                } else if (e.key === 'Escape' && blendMenuOpen) {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  closeBlendMenu(true);
                                }
                              }}
                              className={`w-[46%] min-w-0 h-[var(--ui-control-height)] bg-ui-input text-ui-primary border text-[11px] px-1.5 rounded-ui-sm cursor-pointer flex items-center justify-between gap-1 transition-colors ${
                                blendMenuOpen
                                  ? 'border-ui-accent-border bg-ui-control-active'
                                  : 'border-ui-subtle hover:border-ui-default'
                              }`}
                              title={t('Blend Mode (Click for live preview · Scroll wheel to cycle)')}
                            >
                              <span className="truncate">
                                {tc('blendMode', currentBlendEntry.label)}
                              </span>
                              <ChevronDown className="w-3 h-3 text-ui-muted shrink-0" />
                            </button>

                            {blendMenuOpen &&
                              typeof document !== 'undefined' &&
                              createPortal(
                                <div
                                  ref={blendPopoverRef}
                                  role="listbox"
                                  aria-label={t('Blend Mode')}
                                  data-testid="layer-blend-mode-popover"
                                  data-native-occluder="true"
                                  onPointerDown={(e) => e.stopPropagation()}
                                  onWheel={(e) => e.stopPropagation()}
                                  onMouseLeave={() => {
                                    const origin = blendPreviewOriginRef.current;
                                    if (
                                      origin &&
                                      !origin.committed &&
                                      origin.currentMode !== origin.originalMode
                                    ) {
                                      origin.currentMode = origin.originalMode;
                                      onSetBlendMode(origin.layerId, origin.originalMode, {
                                        preview: true,
                                      });
                                    }
                                  }}
                                  style={{
                                    position: 'fixed',
                                    top: blendMenuPos.top,
                                    left: blendMenuPos.left,
                                    width: blendMenuPos.width,
                                    zIndex: 1000,
                                  }}
                                  className="max-h-64 overflow-y-auto rounded-ui-md bg-ui-elevated border border-ui-default shadow-ui-popover p-1 text-[11px] text-ui-primary select-none space-y-0.5"
                                >
                                  {BLEND_MODES.map((mode) => {
                                    const isSelected = activeLayer.blendMode === mode.value;
                                    return (
                                      <button
                                        key={mode.value}
                                        type="button"
                                        role="option"
                                        aria-selected={isSelected}
                                        data-testid={`layer-blend-option-${mode.value}`}
                                        onPointerEnter={() => {
                                          const origin = blendPreviewOriginRef.current;
                                          if (origin && origin.currentMode !== mode.value) {
                                            origin.currentMode = mode.value;
                                            onSetBlendMode(activeLayer.id, mode.value, {
                                              preview: true,
                                            });
                                          }
                                        }}
                                        onClick={() => {
                                          const origin = blendPreviewOriginRef.current;
                                          const prevCurrent = origin?.currentMode ?? activeLayer.blendMode;
                                          if (origin) {
                                            origin.committed = true;
                                            origin.currentMode = mode.value;
                                          }
                                          if (!origin || mode.value !== origin.originalMode) {
                                            onSetBlendMode(activeLayer.id, mode.value);
                                          } else if (prevCurrent !== origin.originalMode) {
                                            onSetBlendMode(activeLayer.id, mode.value, {
                                              preview: true,
                                            });
                                          }
                                          closeBlendMenu(false);
                                          blendTriggerRef.current?.blur?.();
                                        }}
                                        className={`w-full flex items-center justify-between gap-1.5 px-2 py-1 rounded-ui-xs text-left cursor-pointer transition-colors ${
                                          isSelected
                                            ? 'bg-ui-control-active text-ui-accent font-medium'
                                            : 'text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
                                        }`}
                                      >
                                        <span className="truncate">
                                          {tc('blendMode', mode.label)}
                                        </span>
                                        {isSelected && (
                                          <Check className="w-3 h-3 text-ui-accent shrink-0" />
                                        )}
                                      </button>
                                    );
                                  })}
                                </div>,
                                document.body
                              )}
                          </>
                        );
                      })()}

                      <ScrubSlider
                        aria-label={t('Layer Opacity')}
                        variant="opacity"
                        size="sm"
                        hideLabel
                        min={0}
                        max={100}
                        step={1}
                        defaultValue={100}
                        unit="%"
                        value={Math.round(activeLayer.opacity * 100)}
                        onChange={(v) => onSetOpacity(activeLayer.id, v / 100)}
                        title={t('Layer Opacity: {percent}%', {
                          percent: Math.round(activeLayer.opacity * 100),
                        })}
                        className="flex-1 min-w-0"
                      />
                    </div>

                    {/* Row 2: Lock / Clip / Alpha-Lock / Mask / Reference Quick Strip */}
                    <div className="flex items-center justify-between gap-1 pt-0.5">
                      <div className="flex items-center gap-0.5">
                        <IconButton
                          size="xs"
                          active={Boolean(activeLayer.locked)}
                          onClick={() => onToggleLock(activeLayer.id)}
                          title={activeLayer.locked ? t('Unlock Layer') : t('Lock Layer')}
                          icon={
                            activeLayer.locked ? (
                              <Lock className="w-3 h-3" />
                            ) : (
                              <Unlock className="w-3 h-3" />
                            )
                          }
                        />
                        {activeLayer.id !== 'layer-bg' && (
                          <IconButton
                            size="xs"
                            active={Boolean(activeLayer.clipped)}
                            onClick={() => onToggleClipping?.(activeLayer.id)}
                            title={t('Clip to Layer Below')}
                            icon={<ClipToLayerIcon />}
                          />
                        )}
                        {activeLayerCanHaveMask && (
                          <IconButton
                            size="xs"
                            active={Boolean(activeLayer.alphaLocked)}
                            onClick={() => onToggleAlphaLock?.(activeLayer.id)}
                            title={t('Lock Transparent Pixels (Alpha Lock)')}
                            icon={<AlphaLockIcon />}
                          />
                        )}
                        {activeLayerCanHaveMask && (onAddLayerMask || onToggleLayerMask) && (
                          <IconButton
                            size="xs"
                            active={activeLayerHasMask && activeLayer.maskEnabled !== false}
                            onClick={(e) => {
                              if (activeLayerHasMask) {
                                onToggleLayerMask?.(activeLayer.id);
                              } else {
                                onAddLayerMask?.(activeLayer.id, { invert: e.altKey });
                              }
                            }}
                            title={
                              activeLayerHasMask
                                ? activeLayer.maskEnabled === false
                                  ? t('Enable Layer Mask')
                                  : t('Disable Layer Mask')
                                : t('Add Layer Mask (Alt+click to invert)')
                            }
                            icon={<LayerMaskIcon className="w-3 h-3" />}
                          />
                        )}
                        <IconButton
                          size="xs"
                          active={Boolean(activeLayer.isReference)}
                          onClick={() => onToggleReferenceLayer?.(activeLayer.id)}
                          title={t('Reference Layer')}
                          icon={<Compass className="w-3 h-3" />}
                        />
                        {onSetLayerColorLabel && (
                          <div ref={colorLabelPickerRef} className="relative">
                            <IconButton
                              size="xs"
                              data-testid="active-layer-color-label-btn"
                              active={Boolean(activeLayerColorPreset) || isColorLabelPickerOpen}
                              onClick={() => {
                                if (!isColorLabelPickerOpen) {
                                  setColorLabelPopoverPos(computeColorLabelPopoverPos());
                                  setIsColorLabelPickerOpen(true);
                                } else {
                                  setIsColorLabelPickerOpen(false);
                                }
                              }}
                              title={
                                activeLayerColorPreset
                                  ? t('Layer Color Label: {name}', {
                                      name: td(activeLayerColorPreset.name),
                                    })
                                  : t('Set Layer Color Label')
                              }
                              icon={
                                activeLayerColorPreset ? (
                                  <span
                                    className="w-2.5 h-2.5 rounded-full border border-white/40 shrink-0"
                                    style={{ backgroundColor: activeLayerColorPreset.swatchHex }}
                                  />
                                ) : (
                                  <Tag className="w-3 h-3" />
                                )
                              }
                            />
                            {isColorLabelPickerOpen && (
                              <div
                                ref={colorLabelPopoverRef}
                                data-testid="active-layer-color-label-popover"
                                data-native-occluder="true"
                                onPointerDown={(e) => e.stopPropagation()}
                                onWheel={(e) => e.stopPropagation()}
                                style={{
                                  top: colorLabelPopoverPos.top,
                                  left: colorLabelPopoverPos.left,
                                }}
                                className="fixed z-50 p-1.5 rounded-ui-md bg-ui-elevated border border-ui-default shadow-ui-popover flex items-center gap-1"
                              >
                                {LAYER_COLOR_LABEL_PRESETS.map((preset) => {
                                  const currentLabel: LayerColorLabel =
                                    activeLayer.colorLabel && activeLayer.colorLabel !== 'none'
                                      ? activeLayer.colorLabel
                                      : 'none';
                                  const isPicked = currentLabel === preset.id;
                                  return (
                                    <button
                                      key={preset.id}
                                      type="button"
                                      data-testid={`active-color-label-option-${preset.id}`}
                                      onClick={() => {
                                        onSetLayerColorLabel(activeLayer.id, preset.id);
                                        setIsColorLabelPickerOpen(false);
                                      }}
                                      title={td(preset.name)}
                                      className={`w-4 h-4 rounded-full flex items-center justify-center transition-transform hover:scale-110 cursor-pointer ${
                                        isPicked
                                          ? 'ring-2 ring-ui-accent ring-offset-1 ring-offset-[var(--ui-bg-elevated)]'
                                          : 'border border-ui-default'
                                      }`}
                                      style={
                                        preset.id !== 'none'
                                          ? { backgroundColor: preset.swatchHex }
                                          : undefined
                                      }
                                    >
                                      {preset.id === 'none' && (
                                        <Ban className="w-2.5 h-2.5 text-ui-muted" />
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                        {isCollabActive && onToggleOwnerLock && activeLayer.id !== 'layer-bg' && (
                          <IconButton
                            size="xs"
                            variant="warning"
                            active={Boolean(activeLayer.reservedByPeerId)}
                            onClick={() => onToggleOwnerLock(activeLayer.id)}
                            title={
                              activeLayer.reservedByPeerId
                                ? t('Owner-Locked by {owner} (click to unlock)', {
                                    owner: activeLayer.reservedByPeerName || t('Owner'),
                                  })
                                : t('Lock Layer to Owner (prevents edits by other peers)')
                            }
                            icon={<Shield className="w-3 h-3" />}
                          />
                        )}
                      </div>

                      <div className="flex items-center gap-0.5">
                        {onOpen3DLayer && (
                          <IconButton
                            size="xs"
                            onClick={onOpen3DLayer}
                            title={t('3D Reference Layer')}
                            icon={<Box className="w-3 h-3" />}
                          />
                        )}
                        {isFolderLikeLayer(activeLayer) && onMergeFolder && (
                          <IconButton
                            size="xs"
                            disabled={activeLayer.locked}
                            onClick={() => onMergeFolder(activeLayer.id)}
                            title={
                              activeLayer.locked
                                ? t('Unlock folder to merge')
                                : t('Merge Folder into Single Layer')
                            }
                            icon={<Layers className="w-3 h-3" />}
                          />
                        )}
                        {isFolderLikeLayer(activeLayer) && onTransformLayer && (
                          <IconButton
                            size="xs"
                            disabled={activeLayer.locked}
                            onClick={() => onTransformLayer()}
                            title={
                              activeLayer.locked
                                ? t('Unlock folder to transform')
                                : t('Transform Folder (Ctrl+T)')
                            }
                            icon={<Scaling className="w-3 h-3" />}
                          />
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* TASK-214 — PdfLinked layer controls (page/crop/renderBg/stacking) */}
                {activeLayer && activeLayer.type === 'pdf-linked' && (
                  <PdfLinkedLayerControls
                    layer={activeLayer}
                    sourcePageCount={pdfSourcePageCount}
                    onUpdate={onUpdatePdfLinkedLayer}
                    onMoveLayer={onMoveLayer}
                    canMoveUp={layers.findIndex((l) => l.id === activeLayer.id) > 0}
                    canMoveDown={
                      layers.findIndex((l) => l.id === activeLayer.id) < layers.length - 1
                    }
                  />
                )}

                {/* Layer Search & Filter Organization Bar */}
                <div
                  data-testid="layers-search-bar"
                  className="shrink-0 px-1.5 py-1 border-b border-ui-subtle bg-ui-panel space-y-1"
                >
                  <div className="flex items-center gap-1">
                    <div className="relative flex-1 min-w-0 flex items-center">
                      <Search className="w-3 h-3 text-ui-muted absolute left-1.5 pointer-events-none" />
                      <input
                        type="text"
                        data-testid="layer-search-input"
                        value={layerFilter.query}
                        onChange={(e) =>
                          setLayerFilter((prev) => ({ ...prev, query: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (isImeComposing(e)) return;
                          if (e.key === 'Escape') {
                            setLayerFilter((prev) => ({ ...prev, query: '' }));
                            e.currentTarget.blur();
                          }
                        }}
                        placeholder={t('Search layers...')}
                        aria-label={t('Search layers')}
                        autoComplete="off"
                        spellCheck={false}
                        className="w-full h-5 pl-5 pr-4 rounded-ui-xs bg-ui-input border border-ui-subtle focus:border-ui-focus focus:outline-none text-[10.5px] text-ui-primary placeholder:text-ui-muted"
                      />
                      {layerFilter.query && (
                        <button
                          type="button"
                          data-testid="layer-search-clear"
                          onClick={() => setLayerFilter((prev) => ({ ...prev, query: '' }))}
                          title={t('Clear search')}
                          className="absolute right-1 text-ui-muted hover:text-ui-primary cursor-pointer"
                        >
                          <X className="w-2.5 h-2.5" />
                        </button>
                      )}
                    </div>

                    <button
                      type="button"
                      data-testid="layer-filter-toggle"
                      aria-pressed={isFilterStripOpen || hasSecondaryFilter}
                      onClick={() => setIsFilterStripOpen((p) => !p)}
                      title={t('Filter layers by color label or type')}
                      className={`relative h-5 w-5 rounded-ui-xs border flex items-center justify-center shrink-0 transition-colors cursor-pointer ${
                        isFilterStripOpen || hasSecondaryFilter
                          ? 'bg-ui-accent-subtle text-ui-accent border-ui-accent-border'
                          : 'bg-ui-input text-ui-icon-muted hover:text-ui-primary border-ui-subtle hover:bg-ui-control-hover'
                      }`}
                    >
                      <Filter className="w-3 h-3" />
                      {hasSecondaryFilter && (
                        <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-ui-accent" />
                      )}
                    </button>
                  </div>

                  {/* Collapsible Color Label & Kind Filter Strip */}
                  {(isFilterStripOpen || hasSecondaryFilter) && (
                    <div data-testid="layer-filter-strip" className="space-y-1 pt-0.5">
                      <div className="flex items-center justify-between gap-0.5 flex-wrap">
                        <button
                          type="button"
                          data-testid="layer-filter-color-all"
                          aria-pressed={layerFilter.colorLabel === 'all'}
                          onClick={() =>
                            setLayerFilter((prev) => ({ ...prev, colorLabel: 'all' }))
                          }
                          title={t('All Color Labels')}
                          className={`h-4 px-1 rounded-ui-xs text-[9px] cursor-pointer transition-colors ${
                            layerFilter.colorLabel === 'all'
                              ? 'bg-ui-accent-subtle text-ui-accent font-medium'
                              : 'text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover'
                          }`}
                        >
                          {t('All')}
                        </button>
                        {LAYER_COLOR_LABEL_PRESETS.filter((p) => p.id !== 'none').map((preset) => {
                          const isSelectedColor = layerFilter.colorLabel === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              data-testid={`layer-filter-color-${preset.id}`}
                              aria-pressed={isSelectedColor}
                              onClick={() =>
                                setLayerFilter((prev) => ({
                                  ...prev,
                                  colorLabel: prev.colorLabel === preset.id ? 'all' : preset.id,
                                }))
                              }
                              title={t('Filter: {name}', { name: td(preset.name) })}
                              className={`w-3.5 h-3.5 rounded-full transition-transform hover:scale-110 cursor-pointer ${
                                isSelectedColor
                                  ? 'ring-2 ring-ui-accent ring-offset-1 ring-offset-[var(--ui-bg-panel)] scale-110'
                                  : 'opacity-80 hover:opacity-100'
                              }`}
                              style={{ backgroundColor: preset.swatchHex }}
                            />
                          );
                        })}
                        <button
                          type="button"
                          data-testid="layer-filter-color-none"
                          aria-pressed={layerFilter.colorLabel === 'none'}
                          onClick={() =>
                            setLayerFilter((prev) => ({
                              ...prev,
                              colorLabel: prev.colorLabel === 'none' ? 'all' : 'none',
                            }))
                          }
                          title={t('Filter: Unlabeled Layers')}
                          className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center cursor-pointer transition-colors ${
                            layerFilter.colorLabel === 'none'
                              ? 'border-ui-accent bg-ui-accent-subtle text-ui-accent'
                              : 'border-ui-default text-ui-muted hover:text-ui-primary'
                          }`}
                        >
                          <Ban className="w-2 h-2" />
                        </button>
                      </div>

                      <div className="flex items-center gap-1">
                        <select
                          data-testid="layer-kind-filter"
                          aria-label={t('Filter by layer type')}
                          value={layerFilter.kind}
                          onChange={(e) =>
                            setLayerFilter((prev) => ({
                              ...prev,
                              kind: e.target.value as LayerKindFilter,
                            }))
                          }
                          className="flex-1 min-w-0 h-5 px-1 rounded-ui-xs bg-ui-input border border-ui-subtle text-[10px] text-ui-primary cursor-pointer"
                        >
                          <option value="all" className="bg-ui-elevated text-ui-primary">{t('All Kinds')}</option>
                          <option value="raster" className="bg-ui-elevated text-ui-primary">{t('Raster Layers')}</option>
                          <option value="folder" className="bg-ui-elevated text-ui-primary">{t('Folders')}</option>
                          <option value="text" className="bg-ui-elevated text-ui-primary">{t('Text')}</option>
                          <option value="adjustment" className="bg-ui-elevated text-ui-primary">{t('Adjustments')}</option>
                          <option value="tone" className="bg-ui-elevated text-ui-primary">{t('Screentone')}</option>
                          <option value="masked" className="bg-ui-elevated text-ui-primary">{t('Masked')}</option>
                          <option value="reference" className="bg-ui-elevated text-ui-primary">{tc('layerFilter', 'Reference')}</option>
                          <option value="locked" className="bg-ui-elevated text-ui-primary">{t('Locked')}</option>
                          <option value="hidden" className="bg-ui-elevated text-ui-primary">{t('Hidden')}</option>
                        </select>
                        {filterResult.isActive && (
                          <button
                            type="button"
                            data-testid="layer-filter-reset"
                            onClick={resetLayerFilter}
                            className="h-5 px-1.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[9.5px] text-ui-secondary hover:text-ui-primary shrink-0 cursor-pointer transition-colors"
                          >
                            {t('Reset')}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Solo / Isolate Layer Active Banner */}
                {soloedLayer && (
                  <div
                    data-testid="layer-solo-banner"
                    className="shrink-0 px-2 py-1 border-b border-ui-warning/30 bg-ui-warning/10 flex items-center justify-between gap-1.5 text-[10px]"
                  >
                    <div className="flex items-center gap-1 min-w-0 text-ui-warning">
                      <Eye className="w-3 h-3 shrink-0" />
                      <span
                        className="truncate font-medium"
                        title={t('Isolated: {name}', { name: soloedLayer.name })}
                      >
                        {t('Solo: {name}', { name: soloedLayer.name })}
                      </span>
                    </div>
                    <button
                      type="button"
                      data-testid="layer-solo-restore-btn"
                      onClick={() => {
                        if (onExitSoloLayer) onExitSoloLayer();
                        else onSoloLayer?.(soloedLayer.id);
                      }}
                      className="px-1.5 py-0.5 rounded-ui-xs bg-ui-warning/20 hover:bg-ui-warning/30 text-ui-warning font-medium shrink-0 cursor-pointer transition-colors"
                    >
                      {t('Restore')}
                    </button>
                  </div>
                )}

                {/* Spacious Scrollable Layer Stack */}
                <div
                  ref={layerListContainerRef}
                  data-testid="layers-scroll-stack"
                  className="flex-1 overflow-y-auto px-1.5 py-1 space-y-0.5 min-h-0"
                >
                  {filterResult.isActive && filterResult.matchCount === 0 && (
                    <div
                      data-testid="layers-filter-empty"
                      className="py-6 px-3 text-center flex flex-col items-center gap-1.5 text-ui-muted"
                    >
                      <span className="text-[10.5px]">{t('No layers match filter')}</span>
                      <button
                        type="button"
                        onClick={resetLayerFilter}
                        className="px-2 py-0.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-primary cursor-pointer transition-colors"
                      >
                        {t('Clear filter')}
                      </button>
                    </div>
                  )}
                  {layers.map((layer) => {
                    const { depth, hiddenByAncestor } = getLayerTreeInfo(layer);
                    if (filterResult.isActive) {
                      if (!filterResult.visibleLayerIds.has(layer.id)) return null;
                    } else if (hiddenByAncestor) {
                      return null;
                    }

                    const isAncestorContextOnly =
                      filterResult.isActive && filterResult.ancestorOnlyIds.has(layer.id);
                    const isSoloed = soloLayerId === layer.id;
                    const colorLabelPreset = getLayerColorLabelPreset(layer.colorLabel);

                    const isActive = layer.id === activeLayerId;
                    const isSelected = selectedLayerIds ? selectedLayerIds.includes(layer.id) : isActive;
                    const isFolder = isFolderLikeLayer(layer);
                    const isFrameFolder = layer.type === 'frame-folder';
                    const isTarget = dropIndicator?.id === layer.id;
                    const isExternalTarget =
                      Boolean(externalFileDropIndicator?.active) &&
                      externalFileDropIndicator?.targetLayerId === layer.id;
                    const isDropInside =
                      (isTarget && dropIndicator.position === 'inside') ||
                      (isExternalTarget && externalFileDropIndicator?.position === 'inside');
                    const isDropAbove =
                      (isTarget && dropIndicator.position === 'above') ||
                      (isExternalTarget && externalFileDropIndicator?.position === 'above');
                    const isDropBelow =
                      (isTarget && dropIndicator.position === 'below') ||
                      (isExternalTarget && externalFileDropIndicator?.position === 'below');
                    const isBeingDragged =
                      draggedLayerId === layer.id ||
                      (draggedLayerId !== null &&
                        Boolean(selectedLayerIds?.includes(draggedLayerId)) &&
                        Boolean(selectedLayerIds?.includes(layer.id)));

                    const hasStyles = Boolean(
                      (layer.styles?.stroke?.enabled && layer.styles.stroke.size > 0) ||
                        (layer.styles?.dropShadow?.enabled && layer.styles.dropShadow.opacity > 0) ||
                        (layer.styles?.outerGlow?.enabled && layer.styles.outerGlow.opacity > 0)
                    );
                    const blendLabel = tc(
                      'blendMode',
                      BLEND_MODE_LABELS.get(layer.blendMode) ?? layer.blendMode
                    );
                    const isDefaultBlend = isFolder
                      ? layer.blendMode === 'pass-through' || layer.blendMode === 'normal'
                      : layer.blendMode === 'normal';
                    const opacityPct = Math.round(layer.opacity * 100);
                    const showSubMeta =
                      !isFolder &&
                      (thumbMetrics.alwaysShowSubMeta ||
                        (layerThumbSize === 'standard' && (!isDefaultBlend || opacityPct < 100)));

                    const thumbBoxStyle: React.CSSProperties = {
                      width: `${thumbMetrics.thumbPx}px`,
                      height: `${thumbMetrics.thumbPx}px`,
                    };
                    const maskBoxStyle: React.CSSProperties = {
                      width: `${thumbMetrics.maskPx}px`,
                      height: `${thumbMetrics.maskPx}px`,
                    };

                    return (
                      <div
                        key={layer.id}
                        data-layer-id={layer.id}
                        data-layer-type={layer.type}
                        data-layer-folder={isFolder ? 'true' : 'false'}
                        data-layer-depth={depth}
                        data-layer-active={isActive ? 'true' : 'false'}
                        data-layer-color-label={layer.colorLabel || 'none'}
                        data-layer-solo={isSoloed ? 'true' : undefined}
                        draggable={false}
                        style={
                          colorLabelPreset && !isSelected && !isDropInside
                            ? { backgroundColor: colorLabelPreset.rowTint }
                            : undefined
                        }
                        onDragStart={(e) => e.preventDefault()}
                        onPointerDown={(e) => handleLayerPointerDown(e, layer.id)}
                        onClick={(e) => {
                          if (justDraggedRef.current) return;
                          if (onToggleLayerSelection) {
                            onToggleLayerSelection(layer.id, e.shiftKey, e.ctrlKey || e.metaKey);
                          } else {
                            onSelectLayer(layer.id);
                          }
                          if (
                            activeEditTarget === 'mask' &&
                            !layer.hasMask &&
                            !layer.maskCanvas &&
                            layer.maskEnabled === undefined &&
                            !layer.maskThumbnailUrl
                          ) {
                            onSelectEditTarget?.('layer');
                          }
                        }}
                        onDoubleClick={() => {
                          if (layer.type === 'adjustment') {
                            onOpenAdjustmentModal?.(layer.id, layer.adjustmentData?.type);
                          } else if (layer.type === 'text' && onEditVectorLayer) {
                            onEditVectorLayer(layer);
                          } else {
                            startRename(layer);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (dragRef.current.active || justDraggedRef.current) return;
                          if (selectedLayerIds && !selectedLayerIds.includes(layer.id)) {
                            onToggleLayerSelection
                              ? onToggleLayerSelection(layer.id, false, false)
                              : onSelectLayer(layer.id);
                          }
                          setContextMenu({ layerId: layer.id, x: e.clientX, y: e.clientY });
                        }}
                        className={`group relative flex items-center rounded-ui-xs border transition-colors select-none touch-none ${
                          isFolder ? thumbMetrics.folderRowPadClass : thumbMetrics.rowPadClass
                        } ${
                          isDropInside
                            ? 'bg-ui-accent-subtle border-ui-accent ring-1 ring-ui-accent'
                            : isSelected
                              ? isActive
                                ? 'bg-ui-accent-subtle text-ui-primary border-ui-accent-border/40'
                                : 'bg-ui-accent-subtle/55 text-ui-primary border-transparent'
                              : 'border-transparent text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
                        } ${isBeingDragged ? 'opacity-40 cursor-grabbing' : filterResult.isActive ? 'cursor-pointer' : 'cursor-grab'} ${
                          isAncestorContextOnly ? 'opacity-65' : ''
                        }`}
                      >
                        {/* Crisp 2px Leading Accent Bar on Selected Rows */}
                        {isSelected && (
                          <span
                            aria-hidden="true"
                            className={`pointer-events-none absolute left-0 top-1 bottom-1 w-[2px] rounded-full ${
                              isActive ? 'bg-ui-accent' : 'bg-ui-accent/45'
                            }`}
                          />
                        )}

                        {isDropAbove && (
                          <div className="absolute -top-0.5 left-0 right-0 h-[2px] rounded-full z-30 pointer-events-none bg-ui-accent" />
                        )}
                        {isDropBelow && (
                          <div className="absolute -bottom-0.5 left-0 right-0 h-[2px] rounded-full z-30 pointer-events-none bg-ui-accent" />
                        )}

                        {/* Fixed Left-Aligned Visibility Eye Rail (Drag to swipe across layers · Alt+Click = Solo) */}
                        <button
                          type="button"
                          data-testid={`layer-eye-${layer.id}`}
                          data-eye-layer-id={layer.id}
                          data-no-drag="true"
                          data-solo-active={isSoloed ? 'true' : undefined}
                          onPointerDown={(e) => {
                            if (e.button !== 0) return;
                            e.preventDefault();
                            e.stopPropagation();
                            eyeSwipeSuppressClickRef.current = true;
                            if (e.altKey && onSoloLayer) {
                              onSoloLayer(layer.id);
                              setTimeout(() => {
                                eyeSwipeSuppressClickRef.current = false;
                              }, 0);
                              return;
                            }
                            const nextVisible = !layer.visible;
                            onToggleVisibility(layer.id);
                            startEyeSwipe(layer.id, nextVisible);
                          }}
                          onPointerEnter={() => {
                            applyEyeSwipeToLayer(layer.id);
                          }}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (eyeSwipeSuppressClickRef.current) {
                              eyeSwipeSuppressClickRef.current = false;
                              return;
                            }
                            if (e.altKey && onSoloLayer) {
                              onSoloLayer(layer.id);
                            } else {
                              onToggleVisibility(layer.id);
                            }
                          }}
                          title={
                            isSoloed
                              ? t('Soloed — Alt+Click to Restore All')
                              : layer.visible
                                ? t('Hide Layer (Drag across rail to batch toggle · Alt+Click to Solo)')
                                : t('Show Layer (Drag across rail to batch toggle · Alt+Click to Solo)')
                          }
                          aria-label={layer.visible ? t('Hide Layer') : t('Show Layer')}
                          aria-pressed={layer.visible}
                          className={`${thumbMetrics.eyeHitClass} self-stretch flex items-center justify-center rounded-ui-xs transition-colors shrink-0 cursor-pointer touch-none ${
                            isSoloed
                              ? 'text-ui-warning bg-ui-warning/15 ring-1 ring-ui-warning/60'
                              : layer.visible
                                ? 'text-ui-icon-muted hover:text-ui-primary hover:bg-ui-control-hover'
                                : 'text-ui-disabled hover:text-ui-muted hover:bg-ui-control-hover'
                          }`}
                        >
                          {layer.visible ? (
                            <Eye className={thumbMetrics.eyeIconClass} />
                          ) : (
                            <EyeOff className={thumbMetrics.eyeIconClass} />
                          )}
                        </button>

                        {/* Layer Color Label Pill Indicator */}
                        {colorLabelPreset && (
                          <span
                            data-testid={`layer-color-tag-${layer.id}`}
                            title={t('Color Label: {name}', { name: td(colorLabelPreset.name) })}
                            className="w-[3.5px] h-3.5 rounded-full shrink-0 -ml-0.5"
                            style={{ backgroundColor: colorLabelPreset.swatchHex }}
                          />
                        )}

                        {/* Nested Folder Vertical Tree Guide Hairlines */}
                        {depth > 0 && (
                          <div
                            aria-hidden="true"
                            className="flex items-stretch self-stretch shrink-0 -my-1"
                          >
                            {Array.from({ length: depth }).map((_, levelIdx) => (
                              <span
                                key={levelIdx}
                                className="w-3 relative flex justify-center shrink-0"
                              >
                                <span className="w-px h-full bg-ui-default/70" />
                              </span>
                            ))}
                          </div>
                        )}

                        {/* Clipped Layer Angled Hairline Connector (↳) */}
                        {layer.clipped && (
                          <span
                            title={t('Clipped to layer below')}
                            className="text-ui-accent/85 shrink-0 flex items-center justify-center -ml-0.5"
                          >
                            <ClipConnectorIcon className="w-3 h-3" />
                          </span>
                        )}

                        {/* Folder Controls or Scaled Thumbnail */}
                        {isFolder ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleCollapse(layer.id);
                            }}
                            className="flex items-center gap-1 text-ui-icon-muted hover:text-ui-primary shrink-0 cursor-pointer"
                          >
                            {layer.collapsed ? (
                              <ChevronRight className="w-3 h-3" />
                            ) : (
                              <ChevronDown className="w-3 h-3" />
                            )}
                            {isFrameFolder ? (
                              <Frame className={`${thumbMetrics.iconClass} text-ui-accent`} />
                            ) : layer.collapsed ? (
                              <Folder className={thumbMetrics.iconClass} />
                            ) : (
                              <FolderOpen className={thumbMetrics.iconClass} />
                            )}
                          </button>
                        ) : (
                          <div className="flex items-center gap-1 shrink-0">
                            {layer.type === 'adjustment' ? (
                              <div
                                style={thumbBoxStyle}
                                data-testid={`layer-thumb-${layer.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (justDraggedRef.current) return;
                                  if ((e.ctrlKey || e.metaKey) && onSelectLayerPixels) {
                                    onSelectLayerPixels(
                                      layer.id,
                                      e.shiftKey && e.altKey
                                        ? 'intersect'
                                        : e.shiftKey
                                          ? 'add'
                                          : e.altKey
                                            ? 'subtract'
                                            : 'replace'
                                    );
                                    return;
                                  }
                                  onSelectLayer(layer.id);
                                  onSelectEditTarget?.('layer');
                                }}
                                className={`rounded-ui-xs bg-ui-input flex items-center justify-center shrink-0 ${
                                  isActive && activeEditTarget !== 'mask'
                                    ? 'ring-1 ring-ui-accent'
                                    : 'ring-1 ring-ui-subtle'
                                }`}
                              >
                                <SlidersHorizontal className={`${thumbMetrics.iconClass} text-ui-accent`} />
                              </div>
                            ) : layer.type === 'text' ? (
                              <div
                                style={thumbBoxStyle}
                                data-testid={`layer-thumb-${layer.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (justDraggedRef.current) return;
                                  if ((e.ctrlKey || e.metaKey) && onSelectLayerPixels) {
                                    onSelectLayerPixels(
                                      layer.id,
                                      e.shiftKey && e.altKey
                                        ? 'intersect'
                                        : e.shiftKey
                                          ? 'add'
                                          : e.altKey
                                            ? 'subtract'
                                            : 'replace'
                                    );
                                    return;
                                  }
                                  onSelectLayer(layer.id);
                                  onSelectEditTarget?.('layer');
                                }}
                                onDoubleClick={(e) => {
                                  e.stopPropagation();
                                  onEditVectorLayer?.(layer);
                                }}
                                title={t('Non-destructive Text Layer (Double-click to edit)')}
                                className={`rounded-ui-xs bg-ui-input flex items-center justify-center shrink-0 ${
                                  isActive && activeEditTarget !== 'mask'
                                    ? 'ring-1 ring-ui-accent'
                                    : 'ring-1 ring-ui-accent-border'
                                }`}
                              >
                                <Type className={`${thumbMetrics.iconClass} text-ui-accent`} />
                              </div>
                            ) : (
                              <div
                                style={thumbBoxStyle}
                                data-testid={`layer-thumb-${layer.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (justDraggedRef.current) return;
                                  // CSP / Photoshop: Ctrl+Click thumbnail = selection from layer pixels
                                  if ((e.ctrlKey || e.metaKey) && onSelectLayerPixels && !isFolderLikeLayer(layer)) {
                                    onSelectLayerPixels(
                                      layer.id,
                                      e.shiftKey && e.altKey
                                        ? 'intersect'
                                        : e.shiftKey
                                          ? 'add'
                                          : e.altKey
                                            ? 'subtract'
                                            : 'replace'
                                    );
                                    return;
                                  }
                                  onSelectLayer(layer.id);
                                  onSelectEditTarget?.('layer');
                                }}
                                onDoubleClick={(e) => {
                                  if (isBackgroundLayerId(layer.id) && onSetBackgroundColor) {
                                    e.stopPropagation();
                                    const rect = e.currentTarget.getBoundingClientRect();
                                    setContextMenu(null);
                                    setBgColorPicker({
                                      layerId: layer.id,
                                      x: rect.right,
                                      y: rect.bottom,
                                    });
                                  }
                                }}
                                title={
                                  isBackgroundLayerId(layer.id) && onSetBackgroundColor
                                    ? t('Double-click to change background color')
                                    : onSelectLayerPixels
                                      ? t('Ctrl+Click: select layer pixels')
                                      : undefined
                                }
                                className={`rounded-ui-xs overflow-hidden shrink-0 relative ${
                                  isBackgroundLayerId(layer.id) &&
                                  layer.backgroundColor !== 'transparent'
                                    ? 'bg-white'
                                    : 'ui-layer-thumb-checker'
                                } ${
                                  isActive && activeEditTarget !== 'mask'
                                    ? 'ring-1 ring-ui-accent'
                                    : 'ring-1 ring-ui-default/75'
                                }`}
                              >
                                {layer.thumbnailUrl ? (
                                  <img
                                    src={layer.thumbnailUrl}
                                    alt=""
                                    draggable={false}
                                    className="w-full h-full object-cover pointer-events-none select-none"
                                  />
                                ) : (
                                  <div
                                    className="w-full h-full"
                                    style={{
                                      backgroundColor: isBackgroundLayerId(layer.id)
                                        ? layer.backgroundColor === 'transparent'
                                          ? 'transparent'
                                          : layer.backgroundColor || '#ffffff'
                                        : 'transparent',
                                    }}
                                  />
                                )}
                              </div>
                            )}

                            {(layer.hasMask ||
                              layer.maskCanvas ||
                              layer.maskEnabled !== undefined ||
                              layer.maskThumbnailUrl) && (
                              <div
                                style={maskBoxStyle}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (justDraggedRef.current) return;
                                  onSelectLayer(layer.id);
                                  onSelectEditTarget?.('mask');
                                }}
                                className={`rounded-ui-xs overflow-hidden shrink-0 relative bg-black ${
                                  isActive && activeEditTarget === 'mask'
                                    ? 'ring-[1.5px] ring-ui-accent'
                                    : 'ring-1 ring-ui-default'
                                }`}
                                title={t('Layer Mask')}
                              >
                                {layer.maskThumbnailUrl ? (
                                  <img
                                    src={layer.maskThumbnailUrl}
                                    alt=""
                                    draggable={false}
                                    className="w-full h-full object-cover pointer-events-none select-none"
                                  />
                                ) : (
                                  <div className="w-full h-full bg-white" />
                                )}
                                {layer.maskEnabled === false && (
                                  <div className="absolute inset-0 flex items-center justify-center">
                                    <div className="w-[140%] h-[1.5px] bg-ui-danger rotate-45" />
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}

                        {/* Layer Name + Optional Large/Modified Metadata Subtitle */}
                        <div className="flex-1 min-w-0 flex flex-col justify-center">
                          {editingLayerId === layer.id ? (
                            <input
                              type="text"
                              value={editingName}
                              autoFocus
                              autoComplete="off"
                              spellCheck={false}
                              onFocus={(e) => e.currentTarget.select()}
                              onChange={(e) => setEditingName(e.target.value)}
                              onBlur={finishRename}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (isImeComposing(e)) return;
                                if (e.key === 'Enter') finishRename();
                                if (e.key === 'Escape') setEditingLayerId(null);
                              }}
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                if (e.pointerType === 'pen') {
                                  e.preventDefault();
                                  e.currentTarget.focus();
                                }
                              }}
                              onClick={(e) => e.stopPropagation()}
                              className="bg-ui-input border border-ui-focus rounded-ui-xs px-1 py-0.5 text-[11px] text-ui-primary w-full touch-none select-text"
                            />
                          ) : (
                            <>
                              <span
                                onDoubleClick={(e) => {
                                  e.stopPropagation();
                                  startRename(layer);
                                }}
                                title={displayLayerName(layer.name)}
                                className={`text-[11px] leading-tight truncate ${
                                  isActive ? 'text-ui-primary font-medium' : ''
                                } ${!layer.visible ? 'opacity-55' : ''}`}
                              >
                                {displayLayerName(layer.name)}
                              </span>
                              {showSubMeta && (
                                <span className="text-[9.5px] font-ui-mono tabular-nums text-ui-muted truncate leading-tight mt-0.5">
                                  {blendLabel} · {opacityPct}%
                                </span>
                              )}
                            </>
                          )}
                        </div>

                        {/* Compact Metadata Badges */}
                        <div className="flex items-center gap-1 shrink-0 text-[9px] font-ui-mono tabular-nums text-ui-muted">
                          {layer.type === 'vector' && (
                            <span
                              data-testid="layer-type-vector"
                              data-layer-kind="vector"
                              title={t('Vector Layer')}
                              aria-label={t('Vector Layer')}
                              className="text-ui-accent font-semibold"
                            >
                              V
                            </span>
                          )}
                          {layer.type === 'raster' && (
                            <span
                              data-testid="layer-type-raster"
                              data-layer-kind="raster"
                              title={t('Raster Layer')}
                              aria-label={t('Raster Layer')}
                              className="font-semibold"
                            >
                              R
                            </span>
                          )}
                          {isBackgroundLayerId(layer.id) && onSetBackgroundColor && (
                            <button
                              type="button"
                              data-testid="bg-layer-color-btn"
                              data-no-drag="true"
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                const rect = e.currentTarget.getBoundingClientRect();
                                setContextMenu(null);
                                setBgColorPicker((prev) =>
                                  prev?.layerId === layer.id
                                    ? null
                                    : {
                                        layerId: layer.id,
                                        x: rect.right,
                                        y: rect.bottom,
                                      }
                                );
                              }}
                              title={t('Change Background Color')}
                              aria-label={t('Change Background Color')}
                              className={`w-4 h-4 rounded-ui-xs border border-ui-default hover:border-ui-accent hover:scale-105 transition-transform cursor-pointer shrink-0 ${
                                layer.backgroundColor === 'transparent'
                                  ? 'ui-layer-thumb-checker'
                                  : ''
                              }`}
                              style={
                                layer.backgroundColor === 'transparent'
                                  ? undefined
                                  : { backgroundColor: layer.backgroundColor || '#ffffff' }
                              }
                            />
                          )}
                          {layer.alphaLocked && (
                            <span title={t('Alpha Locked')} className="text-ui-accent/85 flex items-center">
                              <AlphaLockIcon className="w-2.5 h-2.5" />
                            </span>
                          )}
                          {layer.isReference && (
                            <span title={t('Reference Layer')} className="text-ui-accent/85 flex items-center">
                              <Compass className="w-2.5 h-2.5" />
                            </span>
                          )}
                          {layer.expressionColor && layer.expressionColor !== 'color' && (
                            <span>{layer.expressionColor === 'monochrome' ? '1b' : 'Gr'}</span>
                          )}
                          {layer.toneEnabled && <span>{layer.toneFrequency ?? 60}L</span>}
                          {hasStyles && <span>fx</span>}
                          {!showSubMeta && layer.opacity < 0.99 && <span>{opacityPct}%</span>}
                          {layer.reservedByPeerId && (
                            <span
                              title={t('Locked by {owner}', {
                                owner: layer.reservedByPeerName || t('owner'),
                              })}
                              className="text-ui-warning flex items-center"
                            >
                              <Shield className="w-2.5 h-2.5" />
                            </span>
                          )}
                          {layer.locked && <Lock className="w-2.5 h-2.5" />}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Tucked Collapsible Accordions for Advanced Layer Settings */}
                {activeLayer && !isFolderLikeLayer(activeLayer) && (
                  <div className="shrink-0 border-t border-ui-subtle bg-ui-panel max-h-[45%] overflow-y-auto">
                    {/* Accordion 1: Monochrome Expression Color & Color Threshold */}
                    <SectionDisclosure
                      title={t('Expression Color')}
                      dense
                      open={isExpressionAccordionOpen}
                      onToggle={() => setIsExpressionAccordionOpen((p) => !p)}
                      summary={
                        activeLayer.expressionColor === 'monochrome'
                          ? tc('expressionColor', 'Mono')
                          : activeLayer.expressionColor === 'gray'
                            ? t('Gray')
                            : t('Color')
                      }
                    >
                      <SegmentedControl<ExpressionColor>
                        size="xs"
                        fullWidth
                        aria-label={t('Expression Color')}
                        value={activeLayer.expressionColor || 'color'}
                        onChange={(mode) => onSetLayerExpressionColor?.(activeLayer.id, mode)}
                        options={[
                          { value: 'color', label: t('Color') },
                          { value: 'gray', label: t('Gray') },
                          { value: 'monochrome', label: tc('expressionColor', 'Mono') },
                        ]}
                      />

                      {(activeLayer.expressionColor || 'color') === 'monochrome' && (
                        <div className="space-y-2">
                          <ScrubSlider
                            label={t('Threshold')}
                            size="xs"
                            min={1}
                            max={255}
                            step={1}
                            defaultValue={128}
                            value={activeLayer.monoThreshold ?? 128}
                            onChange={(v) => onSetLayerMonoThreshold?.(activeLayer.id, Math.round(v))}
                          />

                          <div className="flex items-center justify-between text-[10px]">
                            <span className="text-ui-muted">{t('Express')}</span>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() =>
                                  onSetLayerMonoExpressMode?.(
                                    activeLayer.id,
                                    !(activeLayer.monoExpressBlack ?? true),
                                    activeLayer.monoExpressWhite ?? true
                                  )
                                }
                                className={`px-1.5 py-0.5 rounded-ui-xs border cursor-pointer transition-colors ${
                                  (activeLayer.monoExpressBlack ?? true)
                                    ? 'bg-ui-control-active text-ui-primary border-ui-default'
                                    : 'bg-ui-input text-ui-muted border-ui-subtle hover:text-ui-primary'
                                }`}
                              >
                                {t('Black')}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  onSetLayerMonoExpressMode?.(
                                    activeLayer.id,
                                    activeLayer.monoExpressBlack ?? true,
                                    !(activeLayer.monoExpressWhite ?? true)
                                  )
                                }
                                className={`px-1.5 py-0.5 rounded-ui-xs border cursor-pointer transition-colors ${
                                  (activeLayer.monoExpressWhite ?? true)
                                    ? 'bg-ui-control-active text-ui-primary border-ui-default'
                                    : 'bg-ui-input text-ui-muted border-ui-subtle hover:text-ui-primary'
                                }`}
                              >
                                {t('White')}
                              </button>
                            </div>
                          </div>
                        </div>
                      )}

                      {(activeLayer.expressionColor || 'color') !== 'color' && (
                        <button
                          type="button"
                          onClick={() => onApplyExpressionColor?.(activeLayer.id)}
                          className="w-full py-1 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer"
                        >
                          {t('Apply Expression Color')}
                        </button>
                      )}
                    </SectionDisclosure>

                    {/* Accordion 2: Screentone & Layer Tint */}
                    <SectionDisclosure
                      title={t('Tone & Tint')}
                      dense
                      open={isEffectsAccordionOpen}
                      onToggle={() => setIsEffectsAccordionOpen((p) => !p)}
                      summary={
                        activeLayer.toneEnabled
                          ? `${activeLayer.toneFrequency ?? 60}L`
                          : activeLayer.layerColorEnabled
                            ? t('Tint')
                            : undefined
                      }
                      summaryTone={
                        activeLayer.toneEnabled || activeLayer.layerColorEnabled
                          ? 'accent'
                          : 'muted'
                      }
                    >
                      <ToggleSwitch
                        size="xs"
                        label={t('Screentone')}
                        checked={Boolean(activeLayer.toneEnabled)}
                        onChange={() => onToggleTone?.(activeLayer.id)}
                      />
                      {onCreateToneLayer && (
                        <button
                          type="button"
                          onClick={onCreateToneLayer}
                          className="w-full h-6 px-2 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover text-[10px] text-ui-primary border border-ui-subtle transition-colors cursor-pointer"
                        >
                          {t('New Screentone Layer...')}
                        </button>
                      )}

                      {activeLayer.toneEnabled && (() => {
                        const isToneLayer = isDedicatedToneLayer(activeLayer);
                        return (
                          <div className="space-y-2">
                            {isToneLayer ? (
                              <ScrubSlider
                                label={t('Density')}
                                size="xs"
                                min={1}
                                max={100}
                                step={1}
                                defaultValue={40}
                                unit="%"
                                value={activeLayer.toneDensity ?? 40}
                                onChange={(v) =>
                                  onSetToneDensity?.(activeLayer.id, Math.round(v))
                                }
                              />
                            ) : (
                              <div className="flex items-center justify-between text-[10px] text-ui-muted">
                                <span>{t('Density')}</span>
                                <span className="font-ui-mono text-ui-secondary">{t('Layer tones')}</span>
                              </div>
                            )}

                            {onSetToneSettings ? (
                              <ToneSettingsPanel
                                value={activeLayer}
                                onChange={(patch) => onSetToneSettings(activeLayer.id, patch)}
                              />
                            ) : (
                              <>
                                <ScrubSlider
                                  label={t('Frequency')}
                                  size="xs"
                                  min={20}
                                  max={85}
                                  step={1}
                                  defaultValue={60}
                                  unit=" LPI"
                                  value={activeLayer.toneFrequency ?? 60}
                                  onChange={(v) =>
                                    onSetToneFrequency?.(activeLayer.id, Math.round(v))
                                  }
                                />
                                <ScrubSlider
                                  label={t('Angle')}
                                  size="xs"
                                  min={0}
                                  max={90}
                                  step={1}
                                  defaultValue={45}
                                  unit="°"
                                  value={activeLayer.toneAngle ?? 45}
                                  onChange={(v) => onSetToneAngle?.(activeLayer.id, Math.round(v))}
                                />
                                <select
                                  value={activeLayer.toneDotShape ?? 'circle'}
                                  onChange={(e) =>
                                    onSetToneDotShape?.(
                                      activeLayer.id,
                                      e.target.value as HalftoneDotShape
                                    )
                                  }
                                  className="w-full h-6 px-1.5 text-[10px] bg-ui-input border border-ui-subtle rounded-ui-xs text-ui-primary"
                                >
                                  <option value="circle" className="bg-ui-elevated text-ui-primary">{t('Circle Dot')}</option>
                                  <option value="euclidean" className="bg-ui-elevated text-ui-primary">{t('Euclidean Dot')}</option>
                                  <option value="line" className="bg-ui-elevated text-ui-primary">{t('Line (Hatching)')}</option>
                                  <option value="diamond" className="bg-ui-elevated text-ui-primary">{t('Diamond')}</option>
                                </select>
                              </>
                            )}
                          </div>
                        );
                      })()}

                      <ToggleSwitch
                        size="xs"
                        label={t('Layer Tint')}
                        checked={Boolean(activeLayer.layerColorEnabled)}
                        onChange={() => onToggleLayerColor?.(activeLayer.id)}
                      />

                      {activeLayer.layerColorEnabled && (() => {
                        const currentMainTint = activeLayer.layerColor || '#1c73c2';
                        const currentSubTint = activeLayer.layerSubColor || '#ffffff';
                        const currentPairExists = layerTintSwatches.some((s) =>
                          isSameTintSwatchPair(s, currentMainTint, currentSubTint)
                        );
                        return (
                          <div className="space-y-1.5" data-testid="layer-tint-controls">
                            <div className="flex items-center justify-between text-[10px]">
                              <span className="text-ui-muted">{t('Main')}</span>
                              <input
                                type="color"
                                aria-label={t('Main')}
                                value={currentMainTint}
                                onChange={(e) => onSetLayerColor?.(activeLayer.id, e.target.value)}
                                className="w-5 h-4 bg-transparent cursor-pointer"
                              />
                            </div>
                            <div className="flex items-center justify-between text-[10px]">
                              <span className="text-ui-muted">{t('Sub')}</span>
                              <input
                                type="color"
                                aria-label={t('Sub')}
                                value={currentSubTint}
                                onChange={(e) => onSetLayerSubColor?.(activeLayer.id, e.target.value)}
                                className="w-5 h-4 bg-transparent cursor-pointer"
                              />
                            </div>

                            {/* Custom Layer Tint Swatches (Main / Sub pairs) */}
                            <div className="space-y-1 pt-0.5" data-testid="layer-tint-swatches">
                              <div className="flex items-center justify-between text-[10px]">
                                <span className="text-ui-muted">{t('Swatches')}</span>
                                <button
                                  type="button"
                                  data-testid="layer-tint-add-swatch"
                                  disabled={currentPairExists}
                                  onClick={() =>
                                    handleAddLayerTintSwatch(currentMainTint, currentSubTint)
                                  }
                                  title={t('Add current colors as swatch')}
                                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[9.5px] text-ui-secondary hover:text-ui-primary disabled:opacity-45 disabled:cursor-default transition-colors cursor-pointer"
                                >
                                  <Plus className="w-2.5 h-2.5" />
                                  <span>{t('Add')}</span>
                                </button>
                              </div>
                              {layerTintSwatches.length > 0 && (
                                <div className="flex flex-wrap items-center gap-1">
                                  {layerTintSwatches.map((swatch) => {
                                    const isActive = isSameTintSwatchPair(
                                      swatch,
                                      currentMainTint,
                                      currentSubTint
                                    );
                                    const swatchTitle = `${t('Main')}: ${swatch.mainColor.toUpperCase()} / ${t('Sub')}: ${swatch.subColor.toUpperCase()}`;
                                    return (
                                      <div
                                        key={swatch.id}
                                        data-testid={`layer-tint-swatch-${swatch.id}`}
                                        className={`group inline-flex items-center rounded-ui-xs border transition-colors ${
                                          isActive
                                            ? 'border-ui-accent bg-ui-control-hover ring-1 ring-ui-accent/50'
                                            : 'border-ui-subtle bg-ui-control hover:border-ui-default'
                                        }`}
                                      >
                                        <button
                                          type="button"
                                          data-testid={`layer-tint-swatch-apply-${swatch.id}`}
                                          title={swatchTitle}
                                          aria-label={swatchTitle}
                                          aria-pressed={isActive}
                                          onClick={() => {
                                            onSetLayerColor?.(activeLayer.id, swatch.mainColor);
                                            onSetLayerSubColor?.(activeLayer.id, swatch.subColor);
                                          }}
                                          className="flex items-center gap-1 pl-1 pr-0.5 py-0.5 cursor-pointer"
                                        >
                                          <span
                                            className="w-4 h-3.5 rounded-[2px] border border-black/30 shrink-0"
                                            style={{
                                              background: `linear-gradient(135deg, ${swatch.mainColor} 50%, ${swatch.subColor} 50%)`,
                                            }}
                                          />
                                        </button>
                                        <button
                                          type="button"
                                          data-testid={`layer-tint-swatch-remove-${swatch.id}`}
                                          title={t('Remove swatch')}
                                          aria-label={t('Remove swatch')}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            handleRemoveLayerTintSwatch(swatch.id);
                                          }}
                                          className="px-0.5 py-0.5 text-ui-muted hover:text-ui-danger transition-colors cursor-pointer"
                                        >
                                          <X className="w-2.5 h-2.5" />
                                        </button>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>

                            <button
                              type="button"
                              onClick={() => onApplyLayerColor?.(activeLayer.id)}
                              className="w-full py-1 rounded-ui-xs bg-ui-control hover:bg-ui-control-hover border border-ui-subtle text-[10px] text-ui-secondary hover:text-ui-primary transition-colors cursor-pointer"
                            >
                              {t('Apply Tint')}
                            </button>
                          </div>
                        );
                      })()}
                    </SectionDisclosure>
                  </div>
                )}

                {/* Crisp Bottom Action Bar: Add Layer, Add Folder, Mask, Adjustments, Layer Styles, Delete */}
                <div
                  data-testid="layers-bottom-action-bar"
                  className="shrink-0 px-1.5 py-1 border-t border-ui-subtle bg-ui-header flex items-center justify-between gap-1"
                >
                  <div className="flex items-center gap-0.5">
                    <IconButton
                      size="xs"
                      onClick={() => onAddLayer('raster')}
                      title={t('New Layer (Ctrl+Shift+N)')}
                      icon={<Plus className="w-3.5 h-3.5" />}
                    />
                    <IconButton
                      size="xs"
                      data-testid="add-vector-layer"
                      onClick={() => onAddLayer('vector')}
                      title={t('New Vector Layer')}
                      icon={<Spline className="w-3.5 h-3.5" />}
                      label="V"
                    />
                    <IconButton
                      size="xs"
                      onClick={() => {
                        if (onGroupSelectedLayers && selectedLayerIds && selectedLayerIds.length > 1) {
                          onGroupSelectedLayers();
                        } else {
                          onAddLayer('folder');
                        }
                      }}
                      title={t('New Folder / Group (Ctrl+G)')}
                      icon={<FolderPlus className="w-3 h-3" />}
                    />
                    {onAddPdfLinkedLayer && (
                      <IconButton
                        size="xs"
                        data-testid="add-pdf-linked-layer"
                        onClick={() => onAddPdfLinkedLayer()}
                        title={t('Link PDF Page as Layer')}
                        icon={<FileText className="w-3 h-3" />}
                      />
                    )}
                    {(onAddLayerMask || onToggleLayerMask) && (
                      <IconButton
                        size="xs"
                        disabled={!activeLayerCanHaveMask}
                        active={Boolean(activeLayerHasMask && activeLayer?.maskEnabled !== false)}
                        onClick={() => {
                          if (!activeLayer) return;
                          if (activeLayerHasMask) {
                            onToggleLayerMask?.(activeLayer.id);
                          } else {
                            onAddLayerMask?.(activeLayer.id);
                          }
                        }}
                        title={
                          activeLayerHasMask
                            ? activeLayer?.maskEnabled === false
                              ? t('Enable Layer Mask')
                              : t('Toggle Layer Mask')
                            : t('Add Layer Mask')
                        }
                        icon={<LayerMaskIcon className="w-3 h-3" />}
                      />
                    )}
                    {onOpenAdjustmentModal && (
                      <IconButton
                        size="xs"
                        onClick={() => onOpenAdjustmentModal(undefined, 'curves')}
                        title={t('New Adjustment Layer')}
                        icon={<SlidersHorizontal className="w-3 h-3" />}
                      />
                    )}
                    {onOpenLayerStylesModal && (
                      <IconButton
                        size="xs"
                        disabled={!activeLayerCanHaveStyles}
                        onClick={() => activeLayer && onOpenLayerStylesModal(activeLayer.id)}
                        title={t('Layer Styles (fx)')}
                        label="fx"
                        className="px-1 font-ui-mono"
                      />
                    )}
                  </div>

                  <div className="flex items-center gap-0.5">
                    {activeLayer && (
                      <IconButton
                        size="xs"
                        onClick={() => onDuplicateLayer(activeLayer.id)}
                        title={t('Duplicate Layer (Ctrl+J)')}
                        icon={<Copy className="w-3 h-3" />}
                      />
                    )}
                    <IconButton
                      size="xs"
                      variant="danger"
                      disabled={!activeLayer}
                      onClick={() => {
                        if (onDeleteSelectedLayers && selectedLayerIds && selectedLayerIds.length > 1) {
                          onDeleteSelectedLayers();
                        } else if (activeLayerId) {
                          onDeleteLayer(activeLayerId);
                        }
                      }}
                      title={t('Delete Layer')}
                      icon={<Trash2 className="w-3 h-3" />}
                    />
                  </div>
                </div>
              </>
            )}
          </div>
        ) : (
          /* History Tab */
          <div className="flex-1 overflow-y-auto px-1.5 py-1 space-y-0.5 min-h-0">
            {!hasOpenDocument || safeHistoryList.length === 0 ? (
              <div className="p-4 text-center text-[11px] text-ui-muted">{t('No history')}</div>
            ) : (
              safeHistoryList.map((item, idx) => {
                const isActive = idx === historyIndex;
                const isFuture = idx > historyIndex;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onJumpToHistory(idx)}
                    className={`relative w-full flex items-center justify-between gap-2 px-2 py-1 rounded-ui-xs text-left text-[11px] transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-ui-accent-subtle text-ui-primary font-medium'
                        : isFuture
                          ? 'opacity-45 hover:opacity-80 text-ui-muted'
                          : 'text-ui-secondary hover:text-ui-primary hover:bg-ui-control-hover'
                    }`}
                  >
                    {isActive && (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute left-0 top-1 bottom-1 w-[2px] rounded-full bg-ui-accent"
                      />
                    )}
                    <span className="truncate">{td(item.label)}</span>
                    <span className="text-[9px] font-ui-mono tabular-nums text-ui-muted shrink-0">
                      {item.timeFormatted}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}

        {effectiveTab === 'layers' && hasOpenDocument && externalFileDropIndicator?.active && (
          <div
            data-testid="layers-file-drop-overlay"
            className="pointer-events-none absolute inset-0 z-40 rounded-ui-xs border-2 border-dashed border-ui-accent bg-ui-accent-subtle flex items-end justify-center p-2"
          >
            <span className="px-2 py-0.5 rounded-ui-xs bg-ui-floating border border-ui-accent-border text-[10px] font-medium text-ui-primary shadow-ui-floating">
              {t('Drop image to import layer')}
            </span>
          </div>
        )}
      </section>

      {/* Right-Click Context Menu */}
      {contextMenu &&
        (() => {
          const targetLayer = layers.find((l) => l.id === contextMenu.layerId);
          if (!targetLayer) return null;
          const hasMask = Boolean(
            targetLayer.hasMask ||
              targetLayer.maskCanvas ||
              targetLayer.maskEnabled !== undefined ||
              targetLayer.maskThumbnailUrl
          );
          const isAdj = targetLayer.type === 'adjustment';

          // Portal to <body>: each dock column is its own stacking context (z-10), so a
          // menu rendered inside it is painted under the neighbouring column.
          return createPortal(
            <div
              ref={contextMenuRef}
              role="menu"
              data-native-occluder="true"
              // left / top / max-height are set by positionContextMenu() from the measured size.
              // w-max keeps the width from shrinking to the space left beside the right edge; the flex
              // column keeps the inline-block buttons' widths from adding up into that width.
              className="fixed z-[1000] flex flex-col *:shrink-0 w-max min-w-44 max-w-72 overflow-x-hidden overflow-y-auto overscroll-contain bg-ui-elevated border border-ui-default rounded-ui-md shadow-ui-popover p-1 text-[11px] text-ui-primary select-none"
              onClick={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.preventDefault()}
            >
              <div className="px-2.5 py-1 text-[10px] text-ui-muted truncate">
                {targetLayer.name}
              </div>

              {/* Layer Color Label Quick Picker */}
              {onSetLayerColorLabel && (
                <div
                  data-testid="context-menu-color-labels"
                  className="px-2 py-1 flex items-center gap-1"
                >
                  {LAYER_COLOR_LABEL_PRESETS.map((preset) => {
                    const currentLabel: LayerColorLabel =
                      targetLayer.colorLabel && targetLayer.colorLabel !== 'none'
                        ? targetLayer.colorLabel
                        : 'none';
                    const isPicked = currentLabel === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        data-testid={`context-color-label-${preset.id}`}
                        onClick={() => {
                          onSetLayerColorLabel(targetLayer.id, preset.id);
                          setContextMenu(null);
                        }}
                        title={t('Color Label: {name}', { name: td(preset.name) })}
                        className={`w-3.5 h-3.5 rounded-full flex items-center justify-center transition-transform hover:scale-110 cursor-pointer ${
                          isPicked
                            ? 'ring-2 ring-ui-accent ring-offset-1 ring-offset-[var(--ui-bg-elevated)]'
                            : 'border border-ui-default'
                        }`}
                        style={
                          preset.id !== 'none'
                            ? { backgroundColor: preset.swatchHex }
                            : undefined
                        }
                      >
                        {preset.id === 'none' && <Ban className="w-2 h-2 text-ui-muted" />}
                      </button>
                    );
                  })}
                </div>
              )}

              {onSoloLayer && (
                <button
                  type="button"
                  data-testid="context-menu-solo-btn"
                  onClick={() => {
                    onSoloLayer(targetLayer.id);
                    setContextMenu(null);
                  }}
                  className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover flex items-center justify-between gap-3 cursor-pointer"
                >
                  <span>
                    {soloLayerId === targetLayer.id ? t('Exit Solo Mode') : t('Solo / Isolate Layer')}
                  </span>
                  <span className="text-[9px] text-ui-muted font-ui-mono">{t('Alt+Eye')}</span>
                </button>
              )}

              {isBackgroundLayerId(targetLayer.id) && onSetBackgroundColor && (
                <button
                  type="button"
                  data-testid="context-menu-bg-color"
                  onClick={() => {
                    const menuX = contextMenu.x;
                    const menuY = contextMenu.y;
                    setContextMenu(null);
                    setBgColorPicker({ layerId: targetLayer.id, x: menuX, y: menuY });
                  }}
                  className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover flex items-center justify-between gap-2 cursor-pointer"
                >
                  <span>{t('Change Background Color...')}</span>
                  <span
                    className={`w-3 h-3 rounded-ui-xs border border-ui-default shrink-0 ${
                      targetLayer.backgroundColor === 'transparent'
                        ? 'ui-layer-thumb-checker'
                        : ''
                    }`}
                    style={
                      targetLayer.backgroundColor === 'transparent'
                        ? undefined
                        : { backgroundColor: targetLayer.backgroundColor || '#ffffff' }
                    }
                  />
                </button>
              )}

              <div className="my-0.5 border-t border-ui-subtle" />

              {!isFolderLikeLayer(targetLayer) && (
                <>
                  {!hasMask ? (
                    <button
                      type="button"
                      title={t('Add Layer Mask (Alt+click to invert)')}
                      onClick={(e) => {
                        if (targetLayer.id !== activeLayerId) onSelectLayer(targetLayer.id);
                        onAddLayerMask?.(targetLayer.id, { invert: e.altKey });
                        setContextMenu(null);
                      }}
                      className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
                    >
                      {t('Add Layer Mask')}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          onToggleLayerMask?.(targetLayer.id);
                          setContextMenu(null);
                        }}
                        className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
                      >
                        {targetLayer.maskEnabled === false ? t('Enable Mask') : t('Disable Mask')}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onToggleMaskLinked?.(targetLayer.id);
                          setContextMenu(null);
                        }}
                        className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover flex items-center justify-between cursor-pointer"
                      >
                        <span>{targetLayer.maskLinked === false ? t('Link Mask') : t('Unlink Mask')}</span>
                        <Link2 className="w-3 h-3 text-ui-icon-muted" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onRemoveLayerMask?.(targetLayer.id);
                          setContextMenu(null);
                        }}
                        className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-danger/15 text-ui-danger cursor-pointer"
                      >
                        {t('Delete Mask')}
                      </button>
                    </>
                  )}
                  <div className="my-0.5 border-t border-ui-subtle" />
                </>
              )}

              {isAdj && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenAdjustmentModal?.(targetLayer.id, targetLayer.adjustmentData?.type);
                    setContextMenu(null);
                  }}
                  className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
                >
                  {t('Edit Adjustment...')}
                </button>
              )}

              {onCreateToneLayer && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      onCreateToneLayer();
                      setContextMenu(null);
                    }}
                    className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
                  >
                    {t('New Screentone Layer...')}
                  </button>
                  <div className="my-0.5 border-t border-ui-subtle" />
                </>
              )}

              {onOpenAdjustmentModal && (
                <>
                  {(['curves', 'levels', 'gradient-map', 'color-balance'] as const).map((adjType) => (
                    <button
                      key={adjType}
                      type="button"
                      onClick={() => {
                        onOpenAdjustmentModal(undefined, adjType);
                        setContextMenu(null);
                      }}
                      className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover capitalize cursor-pointer"
                    >
                      {t(`New ${adjType.replace('-', ' ')}...`)}
                    </button>
                  ))}
                  <div className="my-0.5 border-t border-ui-subtle" />
                </>
              )}

              {targetLayer.type === 'text' && onEditVectorLayer && (
                <button
                  type="button"
                  onClick={() => {
                    onEditVectorLayer(targetLayer);
                    setContextMenu(null);
                  }}
                  className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover text-ui-accent cursor-pointer"
                >
                  {t('Edit Text...')}
                </button>
              )}

              {(targetLayer.type === 'text' || targetLayer.type === 'vector') &&
                onRasterizeLayer && (
                  <button
                    type="button"
                    onClick={() => {
                      onRasterizeLayer(targetLayer.id);
                      setContextMenu(null);
                    }}
                    className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
                  >
                    {t('Rasterize Layer')}
                  </button>
                )}

              {!isFolderLikeLayer(targetLayer) &&
                targetLayer.type !== 'adjustment' &&
                onOpenLayerStylesModal && (
                  <button
                    type="button"
                    onClick={() => {
                      onOpenLayerStylesModal(targetLayer.id);
                      setContextMenu(null);
                    }}
                    className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
                  >
                    {t('Layer Styles...')}
                  </button>
                )}

              {!isFolderLikeLayer(targetLayer) && targetLayer.type !== 'adjustment' && (
                <>
                  {onSelectLayerPixels && (
                    <button
                      type="button"
                      data-testid="context-menu-select-pixels"
                      onClick={() => {
                        onSelectLayerPixels(targetLayer.id, 'replace');
                        setContextMenu(null);
                      }}
                      className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover flex items-center justify-between gap-3 cursor-pointer"
                    >
                      <span>{t('Select Layer Pixels')}</span>
                      <span className="text-[9px] text-ui-muted font-ui-mono">{t('Ctrl+Click')}</span>
                    </button>
                  )}
                  {onToggleClipping && (
                    <button
                      type="button"
                      data-testid="context-menu-clipping"
                      onClick={() => {
                        onToggleClipping(targetLayer.id);
                        setContextMenu(null);
                      }}
                      className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
                    >
                      {targetLayer.clipped ? t('Release Clipping') : t('Clip to Layer Below')}
                    </button>
                  )}
                  {onToggleAlphaLock && (
                    <button
                      type="button"
                      data-testid="context-menu-alpha-lock"
                      onClick={() => {
                        onToggleAlphaLock(targetLayer.id);
                        setContextMenu(null);
                      }}
                      className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
                    >
                      {targetLayer.alphaLocked
                        ? t('Unlock Transparent Pixels')
                        : t('Lock Transparent Pixels')}
                    </button>
                  )}
                  {onMergeDown && targetLayer.type === 'raster' && (
                    <button
                      type="button"
                      data-testid="context-menu-merge-down"
                      disabled={targetLayer.locked}
                      onClick={() => {
                        if (targetLayer.id !== activeLayerId) onSelectLayer(targetLayer.id);
                        onMergeDown(targetLayer.id);
                        setContextMenu(null);
                      }}
                      className={`w-full text-left px-2.5 py-1 rounded-ui-xs ${
                        targetLayer.locked
                          ? 'text-ui-disabled cursor-not-allowed'
                          : 'hover:bg-ui-control-hover cursor-pointer'
                      }`}
                    >
                      {t('Merge with Layer Below')}
                    </button>
                  )}
                  <div className="my-0.5 border-t border-ui-subtle" />
                </>
              )}

              {isFolderLikeLayer(targetLayer) && (onMergeFolder || onTransformLayer) && (
                <>
                  {onMergeFolder && (
                    <button
                      type="button"
                      disabled={targetLayer.locked}
                      onClick={() => {
                        onMergeFolder(targetLayer.id);
                        setContextMenu(null);
                      }}
                      className={`w-full text-left px-2.5 py-1 rounded-ui-xs ${
                        targetLayer.locked
                          ? 'text-ui-disabled cursor-not-allowed'
                          : 'hover:bg-ui-control-hover cursor-pointer'
                      }`}
                    >
                      {t('Merge Folder')}
                    </button>
                  )}
                  {onTransformLayer && (
                    <button
                      type="button"
                      disabled={targetLayer.locked}
                      onClick={() => {
                        onTransformLayer();
                        setContextMenu(null);
                      }}
                      className={`w-full text-left px-2.5 py-1 rounded-ui-xs ${
                        targetLayer.locked
                          ? 'text-ui-disabled cursor-not-allowed'
                          : 'hover:bg-ui-control-hover cursor-pointer'
                      }`}
                    >
                      {t('Transform Folder (Ctrl+T)')}
                    </button>
                  )}
                  <div className="my-0.5 border-t border-ui-subtle" />
                </>
              )}

              {onGroupSelectedLayers && (
                <button
                  type="button"
                  onClick={() => {
                    onGroupSelectedLayers();
                    setContextMenu(null);
                  }}
                  className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
                >
                  {t('Group (Ctrl+G)')}
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  onDuplicateLayer(targetLayer.id);
                  setContextMenu(null);
                }}
                className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
              >
                {t('Duplicate')}
              </button>

              <button
                type="button"
                onClick={() => {
                  startRename(targetLayer);
                  setContextMenu(null);
                }}
                className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover cursor-pointer"
              >
                {t('Rename')}
              </button>

              {targetLayer.id !== 'layer-bg' && (
                <button
                  type="button"
                  onClick={() => {
                    if (onDeleteSelectedLayers && selectedLayerIds && selectedLayerIds.length > 1) {
                      onDeleteSelectedLayers();
                    } else {
                      onDeleteLayer(targetLayer.id);
                    }
                    setContextMenu(null);
                  }}
                  className="w-full text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-danger/15 text-ui-danger cursor-pointer"
                >
                  {t('Delete')}
                </button>
              )}
            </div>,
            document.body
          );
        })()}

      {/* Layer Action Bar Context Menu (Move to Top / Move to Bottom) */}
      {actionBarMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={actionBarMenuRef}
            data-testid="layers-action-bar-context-menu"
            data-native-occluder="true"
            style={{ left: actionBarMenu.x, top: actionBarMenu.y, zIndex: 1000 }}
            className="fixed min-w-[164px] rounded-ui-md bg-ui-elevated border border-ui-default shadow-ui-popover p-1 text-[11px] text-ui-primary select-none"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => {
                workspaceStoreActions.setLayerActionBarPosition(
                  layerActionBarPosition === 'top' ? 'bottom' : 'top'
                );
                setActionBarMenu(null);
              }}
              className="w-full flex items-center gap-2 text-left px-2.5 py-1 rounded-ui-xs hover:bg-ui-control-hover text-ui-secondary hover:text-ui-primary cursor-pointer"
            >
              {layerActionBarPosition === 'top' ? (
                <>
                  <ArrowDownToLine className="w-3 h-3 shrink-0" />
                  <span>{t('Move to Bottom')}</span>
                </>
              ) : (
                <>
                  <ArrowUpToLine className="w-3 h-3 shrink-0" />
                  <span>{t('Move to Top')}</span>
                </>
              )}
            </button>
          </div>,
          document.body
        )}

      {/* Quick Background Layer Color Picker Popover */}
      {bgColorPicker &&
        onSetBackgroundColor &&
        (() => {
          const targetBg = layers.find((l) => l.id === bgColorPicker.layerId);
          if (!targetBg) return null;
          return (
            <BackgroundColorPopover
              layerId={targetBg.id}
              currentColor={targetBg.backgroundColor || '#ffffff'}
              anchorX={bgColorPicker.x}
              anchorY={bgColorPicker.y}
              primaryColorOverride={primaryColor}
              onSelectColor={onSetBackgroundColor}
              onClose={() => setBgColorPicker(null)}
            />
          );
        })()}
    </aside>
  );
});

RightSidebar.displayName = 'RightSidebar';
