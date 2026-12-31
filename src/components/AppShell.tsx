import React, { useMemo, useCallback, useEffect, useState, useRef } from 'react';
import {
  AdjustmentType,
  AnimationTimeline,
  BlendMode,
  CanvasSelection,
  ExpressionColor,
  HistoryItemMeta,
  LayerColorLabel,
  LayerItem,
  MenuSection,
  NewCanvasOptions,
  NotebookDocumentMeta,
  PdfLinkedMeta,
  TransformSession,
  ShapeDragPreview,
  GradientDragPreview,
  GradientMeshState,
  PenPathSession,
  ToneLayerSettings,
  hasPdfLinkedLayers,
} from '../types/editor';
import {
  appendNotebookPage,
  createNotebookFromInkDocument,
  createPdfLinkedLayer,
  sanitizePdfLinkedMeta,
  selectNotebookPage,
} from '../utils/notebookModel';
// INK-NB-VEC — the hybrid export service + pdf-lib load lazily through the
// runner (dynamic import), never as a static main-bundle import (Invariant 1).
import { runNotebookHybridPdfExport } from '../utils/notebookHybridExportRunner';
import { webDocumentStorage } from '../utils/webStorage/webDocumentStorage';
import type { CloneSourceIndicator } from '../hooks/drawing/useRetouchTool';
import type { QuickShapePreviewState } from '../utils/quickShapeEngine';
import { CollabPeer } from '../types/multiplayer';
import { RecentDocument } from '../utils/recentDocumentsManager';
import {
  ModifierAction,
  ResizeCanvasOptions,
  resolveEffectiveContinuousScroll,
  resolveEffectiveCenterSizeForMode,
  resolveEffectiveLayoutDirection,
  resolveEffectiveLayoutMode,
  resolveEffectiveTouchPanOnly,
} from '../types/settings';
import { applyAppearanceTokens } from '../utils/themeEngine';
import { CanvasNavigationHandle } from '../hooks/useCanvasNavigation';
import { useNotebookContinuousScroll } from '../hooks/useNotebookContinuousScroll';
import {
  NotebookLayoutSwitcher,
  buildNotebookLayoutMenuItems,
  injectNotebookLayoutMenuItems,
} from './NotebookLayoutSwitcher';
import type {
  NotebookGridSize,
  NotebookLayoutDirection,
  NotebookLayoutMode,
} from '../utils/notebookContracts';
import type { NotebookWorldClamp } from '../utils/notebookWorldCamera';
import {
  TextPlacementSession,
  TextDragPreview,
  FrameDragPreview,
  LassoFillPreview,
} from '../hooks/drawing/useShapeAndFillTools';
import type { FillAreaPreview } from '../hooks/drawing/easyFillPreview';
import { extractPersistableTextStyle } from '../utils/textSettings';
import type { GradientMeshMarqueeRect } from '../hooks/drawing/useGradientTool';
import type { FrameEditOverlay } from '../utils/frameEditGeometry';
import { AutoAction } from '../utils/autoActionEngine';
import {
  ExternalFileDropPayloadKind,
  ExternalFileDropTarget,
} from '../utils/fileDropImport';
import type { AnimationCelInsertMode } from '../utils/animationEngine';
import type { SymbolAction } from '../utils/layerSymbols';
import { applyInterfaceScale, DEFAULT_INTERFACE_SCALE, getEffectivePhysicalDpr } from '../utils/interfaceScale';
import { LinuxWindowIntegration } from './LinuxWindowIntegration';
import { MacNativeMenuSync } from './MacNativeMenuSync';
import {
  isNativeCanvasActive,
  setNativeStylusOnly,
  setNativeViewport,
  subscribeNativeStylusGesture,
  subscribeNativeStylusRotation,
} from '../utils/nativeEngineBridge';
import { stepBrushSizePreset } from '../utils/brushPresetManager';
import { useTouchPaletteController } from '../hooks/useTouchPaletteController';
import {
  documentStoreActions,
  selectHasOpenDocument,
  store3DActions,
  toolStoreActions,
  uiStoreActions,
  use3DStore,
  useDocumentStore,
  useToolStore,
  useUiStore,
  useWorkspaceStore,
  workspaceStoreActions,
} from '../stores';
import { Header } from './Header';
import { WelcomeScreen } from './WelcomeScreen';
import { EmptyWorkspace } from './EmptyWorkspace';
import { CanvasArea } from './CanvasArea';
import { DocumentTabBar } from './DocumentTabBar';
import { StatusBar } from './StatusBar';
import { DockWorkspace } from './DockWorkspace';
import { NotebookPageNav, NotebookSourceBadge } from './NotebookPageNav';
import { NoteinkUpgradePrompt } from './NoteinkUpgradePrompt';
import { ExportProgressDialog } from './ExportProgressDialog';
import { WorkspaceCommandHandlers } from './CommandBar';
import type { CollabRoomOverlayProps } from './CollabRoomOverlay';
import { ToolOptionsBar } from './ToolOptionsBar';
import { resolveCompactCommandShortcut } from '../utils/searchCommands';
import { useI18n } from '../i18n';

const LazyCollabRoomOverlay = React.lazy(() =>
  import('./CollabRoomOverlay').then((m) => ({ default: m.CollabRoomOverlay }))
);
const LazyAppearanceStudioDrawer = React.lazy(() =>
  import('./AppearanceStudioDrawer').then((m) => ({ default: m.AppearanceStudioDrawer }))
);
const LazySearchCommandsPanel = React.lazy(() =>
  import('./SearchCommandsPanel').then((m) => ({ default: m.SearchCommandsPanel }))
);

const AppearanceStudioLazyHost: React.FC<{ showToast: (msg: string) => void }> = React.memo(
  ({ showToast }) => {
    const isOpen = useUiStore((s) => s.isAppearanceStudioOpen);
    if (!isOpen) return null;
    return (
      <React.Suspense fallback={null}>
        <LazyAppearanceStudioDrawer showToast={showToast} />
      </React.Suspense>
    );
  }
);
AppearanceStudioLazyHost.displayName = 'AppearanceStudioLazyHost';

const SearchCommandsLazyHost: React.FC<{
  menuSections: MenuSection[];
  onOpenCollabModal?: () => void;
  showToast: (msg: string) => void;
}> = React.memo(({ menuSections, onOpenCollabModal, showToast }) => {
  const isOpen = useUiStore((s) => s.isSearchCommandsOpen);
  if (!isOpen) return null;
  return (
    <React.Suspense fallback={null}>
      <LazySearchCommandsPanel
        menuSections={menuSections}
        onOpenCollabModal={onOpenCollabModal}
        showToast={showToast}
      />
    </React.Suspense>
  );
});
SearchCommandsLazyHost.displayName = 'SearchCommandsLazyHost';

/**
 * Isolated root CSS-token synchronizer so 60fps appearance slider scrubbing
 * never triggers re-renders of AppShell, Header, or docked palettes.
 */
const AppearanceRootSync: React.FC = React.memo(() => {
  const appearance = useUiStore((s) => s.appSettings.appearance);
  const themePreset = useUiStore((s) => s.appSettings.themePreset);

  useEffect(() => {
    applyAppearanceTokens(document.documentElement, appearance, {
      themePreset,
      legacyAccent: appearance.accent,
    });
  }, [appearance, themePreset]);

  return null;
});
AppearanceRootSync.displayName = 'AppearanceRootSync';

interface CanvasAreaContainerProps {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  onViewportReady: (viewport: HTMLDivElement) => void;
  /**
   * Continuous Scroll — pointerdown interception for seamless neighbor-page
   * activation. Returns true when the event was consumed (a handoff started);
   * the caller should then preventDefault/stopPropagation.
   */
  onNeighborPointerDown?: (clientX: number, clientY: number) => boolean;
  zoom: number;
  pan: { x: number; y: number };
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  navigation: CanvasNavigationHandle;
  isSpaceDown: boolean;
  isShiftDown: boolean;
  isCtrlDown?: boolean;
  isAltDown?: boolean;
  heldModifierAction?: ModifierAction;
  isRotateModifier: boolean;
  isPanning: boolean;
  isRotating: boolean;
  isZoomDragging?: boolean;
  startPan: (e: React.PointerEvent) => void;
  startRotate: (e: React.PointerEvent) => void;
  startZoomDrag?: (e: React.PointerEvent) => void;
  onSampleColor?: (pt: { x: number; y: number }, commit?: boolean) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onFlipHorizontal?: () => void;
  onResetZoom?: () => void;
  isHovering: boolean;
  cursorPos: { x: number; y: number } | null;
  onPointerDown: (e: React.PointerEvent<HTMLElement>, coalescedEvents?: PointerEvent[]) => void;
  onPointerMove: (
    e: React.PointerEvent<HTMLElement>,
    coalescedEvents?: PointerEvent[],
    predictedEvents?: PointerEvent[]
  ) => void;
  onPointerUp: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  layers: LayerItem[];
  /** TASK-214 — enables pointer-events on the transparent PDF text selection layer. */
  pdfTextSelectMode?: boolean;
  activeLayerId: string;
  getEffectiveOpacity: (layer: LayerItem) => number;
  isLayerEffectivelyVisible: (layer: LayerItem) => boolean;
  interactionRef: React.RefObject<HTMLDivElement | null>;
  peers: CollabPeer[];
  peerCursorStore?: import('../utils/peerCursorStore').PeerCursorStore;
  activePings: Array<{ id: string; x: number; y: number; color: string; name: string }>;
  selection: CanvasSelection | null;
  onDeselect: () => void;
  onTransformSelection: () => void;
  onFillScreentone: () => void;
  onFillColor: () => void;
  onClearSelection: () => void;
  onDeleteOutsideSelection: () => void;
  onCutSelection: () => void;
  onCopySelection: () => void;
  onPasteSelection: () => void;
  onMoveSelectionToNewLayer: () => void;
  onInvertSelection: () => void;
  onExpandSelection: () => void;
  onContractSelection: () => void;
  onFeatherSelection: () => void;
  transformSession: TransformSession | null;
  setTransformSession: React.Dispatch<React.SetStateAction<TransformSession | null>>;
  onApplyTransform: () => void;
  onCancelTransform: () => void;
  textSession: TextPlacementSession | null;
  setTextSession: React.Dispatch<React.SetStateAction<TextPlacementSession | null>>;
  textDragPreview?: TextDragPreview | null;
  onConfirmText: () => void;
  onCancelText: () => void;
  onDeleteText?: () => void;
  onInsertRasterLayer: (layer: LayerItem, canvas: HTMLCanvasElement) => void;
  frameDragPreview?: FrameDragPreview | null;
  frameEditOverlay?: FrameEditOverlay | null;
  shapeDragPreview?: ShapeDragPreview | null;
  quickShapePreview?: QuickShapePreviewState | null;
  lassoFillPreview?: LassoFillPreview | null;
  fillAreaPreview?: FillAreaPreview | null;
  gradientDragPreview?: GradientDragPreview | null;
  gradientMesh?: GradientMeshState | null;
  gradientMeshMarqueeRect?: GradientMeshMarqueeRect | null;
  isRotatingGradientMesh?: boolean;
  onApplyGradientMesh?: () => void;
  onCancelGradientMesh?: () => void;
  onStartRotateGradientMesh?: (e: React.PointerEvent<HTMLElement>) => void;
  cloneSourceIndicator?: CloneSourceIndicator | null;
  penSession?: PenPathSession | null;
  onCommitPenPath?: () => void;
  onCancelPenPath?: () => void;
  onToggleClosePenPath?: () => void;
  animationTimeline: AnimationTimeline | null;
  onUpdateAnimationTimeline: (timeline: AnimationTimeline | null) => void;
  onAddAnimationCel: (frameIndex: number) => void;
  onAnimationCelAction: (mode: AnimationCelInsertMode, targetFrame: number) => void;
  onSymbolAction: (action: SymbolAction) => string | null;
  onCollectCels: () => void;
  onAddCelTrack: () => void;
  onDeleteAnimationCel: (frameIndex: number) => void;
  onSelectCelLayer: (layerId: string) => void;
  onRenameCelLayer: (layerId: string, name: string) => void;
  isExternalFileDropActive?: boolean;
  externalFileDropKind?: ExternalFileDropPayloadKind;
  onApplyResizeCanvas?: (options: ResizeCanvasOptions) => void;
  commandHandlers?: WorkspaceCommandHandlers;
}

/**
 * Isolated store-connected CanvasArea wrapper so tool/brush/color changes only
 * re-render CanvasArea without re-rendering AppShell, Header, or RightSidebar.
 */
const CanvasAreaContainer: React.FC<CanvasAreaContainerProps> = React.memo((props) => {
  const tool = useToolStore((s) => s.tool);
  const brushSettings = useToolStore((s) => s.brushSettings);
  const fillSettings = useToolStore((s) => s.fillSettings);
  const liquifySettings = useToolStore((s) => s.liquifySettings);
  const gradientSettings = useToolStore((s) => s.gradientSettings);
  const retouchSettings = useToolStore((s) => s.retouchSettings);
  const penSettings = useToolStore((s) => s.penSettings);
  const primaryColor = useToolStore((s) => s.primaryColor);
  const secondaryColor = useToolStore((s) => s.secondaryColor);

  const dimensions = useDocumentStore((s) => s.dimensions);
  const colorMode = useDocumentStore((s) => s.colorMode);
  const hasOpenDocument = useDocumentStore(selectHasOpenDocument);
  const perspectiveRuler = useDocumentStore((s) => s.perspectiveRuler);
  const straightRuler = useDocumentStore((s) => s.straightRuler);
  const activeLockedAxis = useDocumentStore((s) => s.activeLockedAxis);
  const softProofSettings = useDocumentStore((s) => s.softProofSettings);
  const valueCheckEnabled = useDocumentStore((s) => s.valueCheckEnabled);

  const showCheckerboard = useUiStore((s) => s.appSettings.showCheckerboard);
  const showCanvasShadow = useUiStore((s) => s.appSettings.showCanvasShadow);
  const showCursorCoordinates = useUiStore((s) => s.appSettings.showCursorCoordinates);
  const showPressureInStatusBar = useUiStore((s) => s.appSettings.showPressureInStatusBar);
  const is3DLayerOpen = useUiStore((s) => s.is3DLayerOpen);
  const initial3DFile = useUiStore((s) => s.initial3DFile);

  const handleClose3DLayer = useCallback(() => {
    uiStoreActions.set3DLayerOpen(false, null);
    const prevTool = use3DStore.getState().previousToolBefore3D;
    store3DActions.resetSceneMeta();
    if (useToolStore.getState().tool === '3d') {
      toolStoreActions.selectTool((prevTool as import('../types/editor').ToolType) || 'brush');
    }
  }, []);

  const handleUpdateTransformSession = useCallback(
    (updater: (prev: TransformSession) => TransformSession) => {
      props.setTransformSession((prev) => (prev ? updater(prev) : null));
    },
    [props.setTransformSession]
  );

  const handleUpdateTextSettings = useCallback(
    (updater: (prev: TextPlacementSession['settings']) => TextPlacementSession['settings']) => {
      props.setTextSession((prev) => {
        if (!prev) return null;
        const nextSettings = updater(prev.settings);
        const prevStyle = extractPersistableTextStyle(prev.settings);
        const nextStyle = extractPersistableTextStyle(nextSettings);
        const styleChanged = (Object.keys(nextStyle) as Array<keyof typeof nextStyle>).some(
          (k) => prevStyle[k] !== nextStyle[k]
        );
        if (styleChanged) {
          toolStoreActions.updateTextSettings(nextStyle);
        }
        return { ...prev, settings: nextSettings };
      });
    },
    [props.setTextSession]
  );

  const editingTextLayerId = props.textSession?.editingLayerId ?? null;
  const effectiveCanvasLayerVisibility = useCallback(
    (layer: LayerItem) => {
      if (editingTextLayerId && layer.id === editingTextLayerId) return false;
      return props.isLayerEffectivelyVisible(layer);
    },
    [editingTextLayerId, props.isLayerEffectivelyVisible]
  );

  const handleMoveTextSession = useCallback(
    (newX: number, newY: number) => {
      props.setTextSession((prev) => (prev ? { ...prev, x: newX, y: newY } : null));
    },
    [props.setTextSession]
  );

  return (
    <CanvasArea
      viewportRef={props.viewportRef}
      onViewportReady={props.onViewportReady}
      onNeighborPointerDown={props.onNeighborPointerDown}
      dimensions={dimensions}
      brushSettings={brushSettings}
      onUpdateBrushSettings={toolStoreActions.updateBrushSettings}
      zoom={props.zoom}
      pan={props.pan}
      rotation={props.rotation}
      flipX={props.flipX}
      flipY={props.flipY}
      navigation={props.navigation}
      isSpaceDown={props.isSpaceDown}
      isShiftDown={props.isShiftDown}
      isCtrlDown={props.isCtrlDown}
      isAltDown={props.isAltDown}
      heldModifierAction={props.heldModifierAction}
      isRotateModifier={props.isRotateModifier}
      isPanning={props.isPanning}
      isRotating={props.isRotating}
      isZoomDragging={props.isZoomDragging}
      onStartPan={props.startPan}
      onStartRotate={props.startRotate}
      onStartZoomDrag={props.startZoomDrag}
      onSampleColor={props.onSampleColor}
      onUndo={props.onUndo}
      onRedo={props.onRedo}
      onFlipHorizontal={props.onFlipHorizontal}
      onResetZoom={props.onResetZoom}
      commandHandlers={props.commandHandlers}
      isHovering={props.isHovering}
      cursorPos={props.cursorPos}
      onPointerDown={props.onPointerDown}
      onPointerMove={props.onPointerMove}
      onPointerUp={props.onPointerUp}
      onPointerEnter={props.onPointerEnter}
      onPointerLeave={props.onPointerLeave}
      layers={props.layers}
      pdfTextSelectMode={props.pdfTextSelectMode}
      activeLayerId={props.activeLayerId}
      colorMode={colorMode}
      getEffectiveOpacity={props.getEffectiveOpacity}
      isLayerEffectivelyVisible={effectiveCanvasLayerVisibility}
      interactionRef={props.interactionRef}
      showCheckerboard={showCheckerboard}
      showCanvasShadow={showCanvasShadow}
      showCursorCoordinates={showCursorCoordinates}
      showPressureInStatusBar={showPressureInStatusBar}
      hasOpenDocument={hasOpenDocument}
      peers={props.peers}
      peerCursorStore={props.peerCursorStore}
      activePings={props.activePings}
      tool={tool}
      fillSettings={fillSettings}
      onUpdateFillSettings={toolStoreActions.updateFillSettings}
      liquifySettings={liquifySettings}
      onUpdateLiquifySettings={toolStoreActions.updateLiquifySettings}
      gradientSettings={gradientSettings}
      retouchSettings={retouchSettings}
      onUpdateRetouchSettings={toolStoreActions.updateRetouchSettings}
      penSettings={penSettings}
      primaryColor={primaryColor}
      onSwapColors={toolStoreActions.swapColors}
      selection={props.selection}
      onDeselect={props.onDeselect}
      onTransformSelection={props.onTransformSelection}
      onFillScreentone={props.onFillScreentone}
      onFillColor={props.onFillColor}
      onClearSelection={props.onClearSelection}
      onDeleteOutsideSelection={props.onDeleteOutsideSelection}
      onCutSelection={props.onCutSelection}
      onCopySelection={props.onCopySelection}
      onPasteSelection={props.onPasteSelection}
      onMoveSelectionToNewLayer={props.onMoveSelectionToNewLayer}
      onInvertSelection={props.onInvertSelection}
      onExpandSelection={props.onExpandSelection}
      onContractSelection={props.onContractSelection}
      onFeatherSelection={props.onFeatherSelection}
      transformSession={props.transformSession}
      onUpdateTransformSession={handleUpdateTransformSession}
      onApplyTransform={props.onApplyTransform}
      onCancelTransform={props.onCancelTransform}
      textSession={props.textSession}
      onUpdateTextSettings={handleUpdateTextSettings}
      onMoveTextSession={handleMoveTextSession}
      onConfirmText={props.onConfirmText}
      onCancelText={props.onCancelText}
      onDeleteText={props.onDeleteText}
      textDragPreview={props.textDragPreview}
      perspectiveRuler={hasOpenDocument ? perspectiveRuler : null}
      onUpdatePerspectiveRuler={documentStoreActions.setPerspectiveRuler}
      straightRuler={hasOpenDocument ? straightRuler : null}
      onUpdateStraightRuler={documentStoreActions.setStraightRuler}
      activeLockedAxis={activeLockedAxis}
      is3DLayerOpen={is3DLayerOpen}
      initial3DFile={initial3DFile}
      onClose3DLayer={handleClose3DLayer}
      onInsertRasterLayer={props.onInsertRasterLayer}
      frameDragPreview={props.frameDragPreview}
      frameEditOverlay={props.frameEditOverlay}
      shapeDragPreview={props.shapeDragPreview}
      quickShapePreview={props.quickShapePreview}
      lassoFillPreview={props.lassoFillPreview}
      fillAreaPreview={props.fillAreaPreview}
      gradientDragPreview={props.gradientDragPreview}
      gradientMesh={props.gradientMesh}
      gradientMeshMarqueeRect={props.gradientMeshMarqueeRect}
      isRotatingGradientMesh={props.isRotatingGradientMesh}
      onApplyGradientMesh={props.onApplyGradientMesh}
      onCancelGradientMesh={props.onCancelGradientMesh}
      onStartRotateGradientMesh={props.onStartRotateGradientMesh}
      cloneSourceIndicator={props.cloneSourceIndicator}
      penSession={props.penSession}
      onCommitPenPath={props.onCommitPenPath}
      onCancelPenPath={props.onCancelPenPath}
      onToggleClosePenPath={props.onToggleClosePenPath}
      secondaryColor={secondaryColor}
      animationTimeline={props.animationTimeline}
      onUpdateAnimationTimeline={props.onUpdateAnimationTimeline}
      onAddAnimationCel={props.onAddAnimationCel}
      onAnimationCelAction={props.onAnimationCelAction}
      onSymbolAction={props.onSymbolAction}
      onCollectCels={props.onCollectCels}
      onAddCelTrack={props.onAddCelTrack}
      onDeleteAnimationCel={props.onDeleteAnimationCel}
      onSelectCelLayer={props.onSelectCelLayer}
      onRenameCelLayer={props.onRenameCelLayer}
      softProofSettings={softProofSettings}
      valueCheckEnabled={valueCheckEnabled}
      isExternalFileDropActive={props.isExternalFileDropActive}
      externalFileDropKind={props.externalFileDropKind}
      onApplyResizeCanvas={props.onApplyResizeCanvas}
    />
  );
});
CanvasAreaContainer.displayName = 'CanvasAreaContainer';

interface StatusBarContainerProps {
  zoom: number;
  rotation: number;
  onResetRotation: () => void;
  onResetZoomTo100?: () => void;
}

/**
 * Isolated store-connected StatusBar wrapper so brush/tool changes only
 * re-render StatusBar without re-rendering AppShell, Header, or Layers.
 */
const StatusBarContainer: React.FC<StatusBarContainerProps> = React.memo(
  ({ zoom, rotation, onResetRotation, onResetZoomTo100 }) => {
    const tool = useToolStore((s) => s.tool);
    const brushSettings = useToolStore((s) => s.brushSettings);
    const dimensions = useDocumentStore((s) => s.dimensions);
    const colorMode = useDocumentStore((s) => s.colorMode);
    const hasOpenDocument = useDocumentStore(selectHasOpenDocument);
    const softProofSettings = useDocumentStore((s) => s.softProofSettings);
    const valueCheckEnabled = useDocumentStore((s) => s.valueCheckEnabled);
    const showCursorCoordinates = useUiStore((s) => s.appSettings.showCursorCoordinates);
    const showPressureInStatusBar = useUiStore((s) => s.appSettings.showPressureInStatusBar);
    const themePreset = useUiStore((s) => s.appSettings.themePreset);
    const statusBarModules = useWorkspaceStore((s) => s.statusBarModules);

    const handleToggleValueCheck = useCallback(() => {
      documentStoreActions.toggleValueCheck();
    }, []);

    return (
      <StatusBar
        tool={tool}
        brushSettings={brushSettings}
        dimensions={dimensions}
        zoom={zoom}
        rotation={rotation}
        onResetRotation={onResetRotation}
        onResetZoomTo100={onResetZoomTo100}
        colorMode={colorMode}
        showCursorCoordinates={showCursorCoordinates}
        showPressureInStatusBar={showPressureInStatusBar}
        modules={statusBarModules}
        hasOpenDocument={hasOpenDocument}
        themePreset={themePreset}
        softProofSettings={softProofSettings}
        valueCheckEnabled={valueCheckEnabled}
        onToggleValueCheck={handleToggleValueCheck}
      />
    );
  }
);
StatusBarContainer.displayName = 'StatusBarContainer';

export interface AppShellProps {
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  pasteFileInputRef: React.RefObject<HTMLInputElement | null>;
  import3DFileInputRef: React.RefObject<HTMLInputElement | null>;
  handleFileInputChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  handlePasteFileInputChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  handleImport3DFileInputChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  // Header props
  canUndo: boolean;
  canRedo: boolean;
  handleUndo: () => void;
  redo: () => void;
  zoom: number;
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoomAndCenter: () => void;
  resetZoomTo100?: () => void;
  rotation: number;
  resetRotation: () => void;
  flipX: boolean;
  flipY: boolean;
  toggleFlipHorizontal: () => void;
  toggleFlipVertical: () => void;
  resetViewFlip: () => void;
  menuSections: MenuSection[];
  handleSelectDocument: (id: string) => void;
  handleCloseDocument: (id: string) => void;
  handleRenameDocument: (id: string, newName: string) => void;
  handleSave: () => void;
  handleSaveIncremental?: () => void;
  handleSaveAs: () => void;
  handleClearActiveLayer: () => void;
  handleMergeDown: (targetLayerId?: string) => void;
  isCollabConnected: boolean;
  isCollabReconnecting?: boolean;
  collabPeerCount: number;
  onOpenCollabModal: () => void;
  collabRoomOverlayProps?: CollabRoomOverlayProps;
  // Welcome props
  handleTriggerOpenFile: () => void;
  handleSelectWelcomeDocument: (doc: RecentDocument) => void;
  /** TASK-210 — open a stored OPFS document from the web catalog. */
  handleOpenSavedDocument?: (docId: string, title: string) => void;
  handleCreateNewCanvas?: (options: NewCanvasOptions) => void;
  showToast: (msg: string) => void;
  // Canvas & Drawing props
  canvasProps: CanvasAreaContainerProps;
  /**
   * Continuous Scroll — shared World-space clamp ref (created in App.tsx,
   * read by useCanvasNavigation's clampPan, written by AppShell's
   * useNotebookContinuousScroll). Optional: without it the hook falls back
   * to an internal ref (World clamping then only affects this subtree).
   */
  notebookWorldClampRef?: React.MutableRefObject<NotebookWorldClamp | null>;
  // RightSidebar props
  historyList: HistoryItemMeta[];
  historyIndex: number;
  jumpToHistoryIndex: (index: number) => void;
  layers: LayerItem[];
  activeLayerId: string;
  selectedLayerIds: string[];
  setActiveLayerId: (id: string) => void;
  toggleLayerSelection: (id: string, isShift: boolean, isCtrl: boolean) => void;
  handleGroupSelectedLayers: () => void;
  handleDeleteSelectedLayers: () => void;
  handleAddLayer: (type?: 'raster' | 'folder' | 'vector') => void;
  duplicateLayer: (id: string) => void;
  handleDeleteLayer: (id: string) => void;
  handleToggleVisibility: (id: string) => void;
  soloLayerId?: string | null;
  handleSoloLayer?: (id: string) => void;
  handleExitSoloLayer?: () => void;
  setLayerColorLabel?: (id: string, colorLabel: LayerColorLabel) => void;
  setBackgroundColor?: (id: string, color: string) => void;
  handleSetOpacity: (id: string, opacity: number) => void;
  setBlendMode: (id: string, blendMode: BlendMode, options?: { preview?: boolean }) => void;
  toggleLock: (id: string) => void;
  toggleOwnerLock?: (id: string) => void;
  toggleAlphaLock: (id: string) => void;
  toggleClipping: (id: string) => void;
  toggleCollapse: (id: string) => void;
  handleRenameLayer: (id: string, name: string) => void;
  moveLayer: (id: string, direction: 'up' | 'down') => void;
  moveLayerToFolder: (id: string, targetFolderId: string | null) => void;
  reorderLayers: (draggedId: string, targetId: string, position: 'above' | 'below' | 'inside') => void;
  handleToggleReferenceLayer: (id: string) => void;
  toggleTone: (id: string) => void;
  setToneSettings: (id: string, patch: ToneLayerSettings, isPreview?: boolean) => void;
  toggleLayerColor: (id: string) => void;
  setLayerColor: (id: string, color: string) => void;
  setLayerSubColor: (id: string, color: string) => void;
  setLayerExpressionColor: (id: string, mode: ExpressionColor) => void;
  setLayerMonoThreshold: (id: string, threshold: number) => void;
  setLayerMonoExpressMode: (id: string, expressBlack: boolean, expressWhite: boolean) => void;
  handleApplyExpressionColor: (id: string) => void;
  handleApplyLayerColor: (id: string) => void;
  addLayerMask: (layerId: string, options?: { invert?: boolean }) => void;
  removeLayerMask: (layerId: string, apply?: boolean) => void;
  toggleLayerMask: (layerId: string) => void;
  toggleMaskLinked: (layerId: string) => void;
  handleOpenAdjustmentModal: (
    layerId?: string,
    initialType?: AdjustmentType
  ) => void;
  handleOpenLayerStylesModal: (layerId?: string) => void;
  onEditVectorLayer?: (layer: LayerItem) => void;
  onRasterizeLayer?: (layerId: string) => void;
  onMergeFolder?: (folderId: string) => void;
  onSelectLayerPixels?: (
    layerId: string,
    mode: 'replace' | 'add' | 'subtract' | 'intersect'
  ) => void;
  onPlayAutoAction?: (action: AutoAction) => void;
  externalFileDropTarget?: ExternalFileDropTarget | null;
  /**
   * TASK-214 — live layer-state setter, used by the notebook chrome to patch
   * `pdf-linked` layer metadata and insert PdfLinked layers. Optional so the
   * legacy canvas path never touches it (Invariant 1).
   */
  onSetLayers?: React.Dispatch<React.SetStateAction<LayerItem[]>>;
  children?: React.ReactNode;
}

export const AppShell: React.FC<AppShellProps> = React.memo(
  ({
    fileInputRef,
    pasteFileInputRef,
    import3DFileInputRef,
    handleFileInputChange,
    handlePasteFileInputChange,
    handleImport3DFileInputChange,
    canUndo,
    canRedo,
    handleUndo,
    redo,
    zoom,
    zoomIn,
    zoomOut,
    resetZoomAndCenter,
    resetZoomTo100,
    rotation,
    resetRotation,
    flipX,
    flipY,
    toggleFlipHorizontal,
    toggleFlipVertical,
    resetViewFlip,
    menuSections,
    handleSelectDocument,
    handleCloseDocument,
    handleRenameDocument,
    handleSave,
    handleSaveIncremental,
    handleSaveAs,
    handleClearActiveLayer,
    handleMergeDown,
    isCollabConnected,
    isCollabReconnecting,
    collabPeerCount,
    onOpenCollabModal,
    collabRoomOverlayProps,
    handleTriggerOpenFile,
    handleSelectWelcomeDocument,
    handleOpenSavedDocument,
    handleCreateNewCanvas,
    showToast,
    canvasProps,
    notebookWorldClampRef,
    historyList,
    historyIndex,
    jumpToHistoryIndex,
    layers,
    activeLayerId,
    selectedLayerIds,
    setActiveLayerId,
    toggleLayerSelection,
    handleGroupSelectedLayers,
    handleDeleteSelectedLayers,
    handleAddLayer,
    duplicateLayer,
    handleDeleteLayer,
    handleToggleVisibility,
    soloLayerId = null,
    handleSoloLayer,
    handleExitSoloLayer,
    setLayerColorLabel,
    setBackgroundColor,
    handleSetOpacity,
    setBlendMode,
    toggleLock,
    toggleOwnerLock,
    toggleAlphaLock,
    toggleClipping,
    toggleCollapse,
    handleRenameLayer,
    moveLayer,
    moveLayerToFolder,
    reorderLayers,
    handleToggleReferenceLayer,
    toggleTone,
    setToneSettings,
    toggleLayerColor,
    setLayerColor,
    setLayerSubColor,
    setLayerExpressionColor,
    setLayerMonoThreshold,
    setLayerMonoExpressMode,
    handleApplyExpressionColor,
    handleApplyLayerColor,
    addLayerMask,
    removeLayerMask,
    toggleLayerMask,
    toggleMaskLinked,
    handleOpenAdjustmentModal,
    handleOpenLayerStylesModal,
    onEditVectorLayer,
    onRasterizeLayer,
    onMergeFolder,
    onSelectLayerPixels,
    onPlayAutoAction,
    externalFileDropTarget = null,
    onSetLayers,
    children,
  }) => {
    const { t } = useI18n();
    const dimensions = useDocumentStore((s) => s.dimensions);
    const colorMode = useDocumentStore((s) => s.colorMode);
    const documents = useDocumentStore((s) => s.documents);
    const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
    const hasOpenDocument = useDocumentStore(selectHasOpenDocument);
    const softProofSettings = useDocumentStore((s) => s.softProofSettings);
    const valueCheckEnabled = useDocumentStore((s) => s.valueCheckEnabled);
    const activeEditTarget = useDocumentStore((s) => s.activeEditTarget);

    const appView = useUiStore((s) => s.appView);
    const modernAccent = useUiStore((s) => s.appSettings.modernAccent || 'neutral');
    const themePreset = useUiStore((s) => s.appSettings.themePreset);
    const interfaceScale = useUiStore(
      (s) => s.appSettings.interfaceScale ?? DEFAULT_INTERFACE_SCALE
    );
    const showCheckerboard = useUiStore((s) => s.appSettings.showCheckerboard);
    const userName = useUiStore((s) => s.appSettings.userName);
    const isAppearanceStudioOpen = useUiStore((s) => s.isAppearanceStudioOpen);
    const isSearchCommandsOpen = useUiStore((s) => s.isSearchCommandsOpen);
    const searchCommandsShortcutOverride = useUiStore(
      (s) => s.appSettings.shortcuts['app.searchCommands']
    );
    const searchCommandsShortcut = useMemo(
      () =>
        resolveCompactCommandShortcut(
          'app.searchCommands',
          searchCommandsShortcutOverride !== undefined
            ? { 'app.searchCommands': searchCommandsShortcutOverride }
            : undefined
        ),
      [searchCommandsShortcutOverride]
    );
    const showStatusBar = useWorkspaceStore((s) => s.showStatusBar);
    const showDocumentTabs = useWorkspaceStore((s) => s.showDocumentTabs);
    const palettesHidden = useWorkspaceStore((s) => s.palettesHidden);
    const hideHeaderInFocus = useWorkspaceStore((s) => s.focusHud.hideHeaderInFocus);

    const isFocusModeActive = palettesHidden && hasOpenDocument && appView === 'workspace';
    const hideHeaderNow = isFocusModeActive && hideHeaderInFocus;
    const stylusOnlyDrawing = useUiStore((s) => s.appSettings.stylusOnlyDrawing);
    const touchPanOnlySetting = useUiStore((s) => s.appSettings.touchPanOnly);
    // Continuous Scroll — tri-state setting (undefined ⇒ default ON for notebooks).
    const continuousScrollSetting = useUiStore((s) => s.appSettings.continuousScroll);
    // Phase 2A — layout arrangement + center block size (tri-state; defaults
    // 'linear'/3 — single-page canvases always resolve to 'linear').
    // Focus Cross UX — `cross` defaults to a 1×1 focus center; `layoutDirection`
    // picks the linear stacking axis (default 'vertical').
    const layoutModeSetting = useUiStore((s) => s.appSettings.layoutMode);
    const centerSizeSetting = useUiStore((s) => s.appSettings.centerSize);
    const layoutDirectionSetting = useUiStore((s) => s.appSettings.layoutDirection);

    useEffect(() => {
      void applyInterfaceScale(interfaceScale);
    }, [interfaceScale]);

    // Failsafe: whenever WelcomeScreen is visible (`appView !== 'workspace'` or `!hasOpenDocument`),
    // strictly hide the Windows DirectComposition canvas visual and restore opaque WebView2 background.
    useEffect(() => {
      if (hasOpenDocument && appView === 'workspace') return;
      if (typeof document !== 'undefined' && document.documentElement) {
        if (typeof document.documentElement.removeAttribute === 'function') {
          document.documentElement.removeAttribute('data-native-canvas');
        } else if (document.documentElement.dataset) {
          delete document.documentElement.dataset.nativeCanvas;
        }
      }
      if (isNativeCanvasActive()) {
        void setNativeViewport({
          xPx: 0,
          yPx: 0,
          widthPx: 0,
          heightPx: 0,
          dpr: getEffectivePhysicalDpr(),
          visible: false,
        });
      }
    }, [hasOpenDocument, appView]);

    // TASK-198: keep the Android host's stylus-only flag in sync with the
    // Settings switch (applied at startup and on every change).
    useEffect(() => {
      if (isNativeCanvasActive()) {
        void setNativeStylusOnly(Boolean(stylusOnlyDrawing));
      }
    }, [stylusOnlyDrawing]);

    // TASK-200: Xiaomi Focus Pen Pro vendor gestures, forwarded from the
    // Android PenEngineClient as Tauri events. Defaults mirror the shipped
    // Krita mapping: squeeze -> eyedropper (pipette), double-press ->
    // temp-eraser toggle, slide up/down -> brush size step. Repeat events
    // from a held squeeze are ignored; only DOWN (action 0) acts.
    useEffect(() => {
      return subscribeNativeStylusGesture((ev: { action: number; repeatCount: number; keyCode: number }) => {
        if (ev.action !== 0 || ev.repeatCount !== 0) return;
        switch (ev.keyCode) {
          case 194: // squeeze -> eyedropper
            toolStoreActions.selectTool('pipette');
            break;
          case 195: // double-press -> toggle eraser
            {
              const cur = useToolStore.getState().tool;
              toolStoreActions.selectTool(cur === 'eraser' ? 'brush' : 'eraser');
            }
            break;
          case 196: // slide up -> brush size +
            {
              const bs = useToolStore.getState().brushSettings;
              const next = stepBrushSizePreset(bs.size ?? 24, 1);
              toolStoreActions.updateBrushSettings({ size: next });
            }
            break;
          case 197: // slide down -> brush size -
            {
              const bs = useToolStore.getState().brushSettings;
              const next = stepBrushSizePreset(bs.size ?? 24, -1);
              toolStoreActions.updateBrushSettings({ size: next });
            }
            break;
          default:
            break;
        }
      });
    }, []);

    // TASK-200: barrel rotation degrees. Kept in a ref-ready subscription
    // (latest value wins); the brush angle follows via the existing cursor
    // angle pipeline consumer where wired, otherwise this is the telemetry
    // seam for the rotation-sensitive brush work.
    const penRotationRef = React.useRef<number | null>(null);
    useEffect(() => {
      return subscribeNativeStylusRotation((ev: { degrees: number }) => {
        penRotationRef.current = ev.degrees;
      });
    }, []);

    const handleToggleFocusMode = useCallback(() => {
      workspaceStoreActions.togglePalettesHidden();
    }, []);

    const pagesProps = useMemo(
      () => ({ onOpenFile: handleTriggerOpenFile }),
      [handleTriggerOpenFile]
    );

    const handleOpenNewCanvas = useCallback(() => {
      uiStoreActions.setNewCanvasModalOpen(true);
    }, []);

    const handleToggleAppearanceStudio = useCallback(() => {
      uiStoreActions.toggleAppearanceStudio();
    }, []);

    const handleOpenSettings = useCallback(() => {
      uiStoreActions.setSettingsModalOpen(true);
    }, []);

    const handleToggleSearchCommands = useCallback(() => {
      uiStoreActions.toggleSearchCommands();
    }, []);

    const handleOpen3DLayer = useCallback(() => {
      toolStoreActions.selectTool('3d');
      uiStoreActions.set3DLayerOpen(true);
    }, []);

    const handleSelectAppView = useCallback(
      (view: 'home' | 'workspace') => {
        uiStoreActions.setAppView(view);
      },
      []
    );

    const handleToggleTransparentColor = useCallback(() => {
      const next = toolStoreActions.toggleTransparentColor();
      showToast(next ? t('Transparent ink mode active') : t('Color ink mode active'));
    }, [showToast, t]);

    const handleSwapColors = useCallback(() => {
      toolStoreActions.swapColors(colorMode);
    }, [colorMode]);

    const handleNewRasterLayer = useCallback(() => {
      handleAddLayer('raster');
    }, [handleAddLayer]);

    const handleDuplicateActiveLayer = useCallback(() => {
      if (activeLayerId) duplicateLayer(activeLayerId);
    }, [activeLayerId, duplicateLayer]);

    const handleZoomActualSize = useCallback(() => {
      if (resetZoomTo100) {
        resetZoomTo100();
      } else {
        canvasProps.navigation.setZoomLive?.(1.0, true);
      }
    }, [resetZoomTo100, canvasProps.navigation]);

    const handleToggleValueCheck = useCallback(() => {
      documentStoreActions.toggleValueCheck();
    }, []);

    // ---- TASK-214 Slice 3: notebook chrome (pages / PdfLinked / upgrade) ----
    const activeDocument = useMemo(
      () => documents.find((d) => d.id === activeDocumentId) ?? null,
      [documents, activeDocumentId]
    );
    const activeNotebook: NotebookDocumentMeta | null = activeDocument?.notebook ?? null;
    const [noteinkUpgrade, setNoteinkUpgrade] = useState<{
      open: boolean;
      trigger: 'page-2' | 'pdf-linked-layer' | null;
    }>({ open: false, trigger: null });
    // Documents where the user chose "Keep .ink" — never nag twice (§1.2).
    const noteinkUpgradeDismissedRef = useRef<Set<string>>(new Set());
    // TASK-214 — PDF text selection mode: toggles pointer-events on the
    // transparent text layer (drawing tools always win via isPdfTextLayerPointerEnabled).
    const [pdfTextSelectMode, setPdfTextSelectMode] = useState(false);

    const handleUpdatePdfLinkedLayer = useCallback(
      (layerId: string, patch: Partial<PdfLinkedMeta>) => {
        if (!onSetLayers) return;
        onSetLayers((prev) =>
          prev.map((l) => {
            if (l.id !== layerId || l.type !== 'pdf-linked') return l;
            const base: PdfLinkedMeta = l.pdfLinked ?? {
              sourceId: activeNotebook?.sources[0]?.id ?? '',
              pageIndex: 0,
              cropRect: null,
              transform: null,
              opacity: 1,
              blendMode: 'normal',
              renderBg: 'opaque',
            };
            const next = sanitizePdfLinkedMeta({ ...base, ...patch });
            return next ? { ...l, pdfLinked: next } : l;
          })
        );
      },
      [onSetLayers, activeNotebook]
    );

    const handleAddPdfLinkedLayer = useCallback(() => {
      const doc = activeDocument;
      if (!doc) return;
      if (!doc.notebook) {
        // .ink document gaining a PdfLinked layer → one-way upgrade prompt (§1.2).
        if (!noteinkUpgradeDismissedRef.current.has(doc.id)) {
          setNoteinkUpgrade({ open: true, trigger: 'pdf-linked-layer' });
        }
        return;
      }
      const source = doc.notebook.sources[0];
      if (!source || !onSetLayers) {
        showToast(t('No PDF source in this notebook yet'));
        return;
      }
      const layer = createPdfLinkedLayer({
        sourceId: source.id,
        pageIndex: doc.notebook.activePageIndex ?? 0,
        cropRect: null,
        transform: null,
        opacity: 1,
        blendMode: 'normal',
        renderBg: 'opaque',
      });
      onSetLayers((prev) => {
        // Stack above the bottom-most (paper Background) layer; the layers
        // array is top-first, so insert at length-1.
        const insertAt = Math.max(0, prev.length - 1);
        return [...prev.slice(0, insertAt), layer, ...prev.slice(insertAt)];
      });
      setActiveLayerId(layer.id);
      showToast(t('Linked PDF page as layer'));
    }, [activeDocument, onSetLayers, setActiveLayerId, showToast, t]);

    const handleAddNotebookPage = useCallback(() => {
      const doc = activeDocument;
      if (!doc) return;
      if (!doc.notebook) {
        // .ink document gaining page 2 → one-way upgrade prompt (§1.2).
        if (!noteinkUpgradeDismissedRef.current.has(doc.id)) {
          setNoteinkUpgrade({ open: true, trigger: 'page-2' });
        }
        return;
      }
      documentStoreActions.setDocuments((prev) =>
        prev.map((d) => {
          if (d.id !== doc.id || !d.notebook) return d;
          const { meta } = appendNotebookPage(d.notebook, d.dimensions);
          return { ...d, notebook: meta };
        })
      );
    }, [activeDocument]);

    const handleSelectNotebookPage = useCallback(
      (index: number) => {
        const doc = activeDocument;
        if (!doc?.notebook) return;
        documentStoreActions.setDocuments((prev) =>
          prev.map((d) => {
            if (d.id !== doc.id || !d.notebook) return d;
            return { ...d, notebook: selectNotebookPage(d.notebook, index) };
          })
        );
        // Engine page-swap lands with the storage slices (TASK-214 Slice 1–2);
        // the frontend notebook model tracks the active page in the meantime.
      },
      [activeDocument]
    );

    // Continuous Scroll — World-Space notebook orchestration: layout, anchor
    // tracking, engine ghost-slot pushes, seamless handoff, nav jump. The
    // clamp ref is shared with useCanvasNavigation (App.tsx) so panning flows
    // across all pages; single-page mode leaves it null (zero overhead).
    const internalWorldClampRef = useRef<NotebookWorldClamp | null>(null);
    const worldClampRef = notebookWorldClampRef ?? internalWorldClampRef;
    // Focus Cross UX: resolved arrangement (shared by the hook + top-bar switcher).
    const effectiveNotebookLayoutMode = resolveEffectiveLayoutMode(
      layoutModeSetting,
      activeNotebook != null
    );
    const continuousScroll = useNotebookContinuousScroll({
      notebook: activeNotebook,
      navigation: canvasProps.navigation,
      docId: activeDocument?.id ?? null,
      viewportRef: canvasProps.viewportRef,
      enabled: resolveEffectiveContinuousScroll(continuousScrollSetting, activeNotebook != null),
      layoutMode: effectiveNotebookLayoutMode,
      centerSize: resolveEffectiveCenterSizeForMode(effectiveNotebookLayoutMode, centerSizeSetting),
      direction: resolveEffectiveLayoutDirection(layoutDirectionSetting),
      worldClampRef,
      onSelectPage: handleSelectNotebookPage,
    });

    // ------------------------------------------------ Notebook Layout switcher
    // Top-bar quick switcher + View-menu injection (Notebook documents only —
    // single-page Canvas mode hides both). Handlers write appSettings through
    // the same path SettingsModal used before the layout controls moved out.
    const handleNotebookLayoutModeChange = useCallback(
      (mode: NotebookLayoutMode) => {
        const current = useUiStore.getState().appSettings;
        uiStoreActions.updateAppSettings({ ...current, layoutMode: mode });
      },
      []
    );
    const handleNotebookCenterSizeChange = useCallback(
      (size: NotebookGridSize) => {
        const current = useUiStore.getState().appSettings;
        uiStoreActions.updateAppSettings({ ...current, centerSize: size });
      },
      []
    );
    const handleNotebookLayoutDirectionChange = useCallback(
      (direction: NotebookLayoutDirection) => {
        const current = useUiStore.getState().appSettings;
        uiStoreActions.updateAppSettings({ ...current, layoutDirection: direction });
      },
      []
    );
    const effectiveNotebookCenterSize = resolveEffectiveCenterSizeForMode(
      effectiveNotebookLayoutMode,
      centerSizeSetting
    );
    const effectiveNotebookDirection = resolveEffectiveLayoutDirection(layoutDirectionSetting);
    const notebookLayoutSwitcherProps = useMemo(
      () =>
        activeNotebook
          ? {
              layoutMode: effectiveNotebookLayoutMode,
              centerSize: effectiveNotebookCenterSize,
              direction: effectiveNotebookDirection,
              onLayoutModeChange: handleNotebookLayoutModeChange,
              onCenterSizeChange: handleNotebookCenterSizeChange,
              onDirectionChange: handleNotebookLayoutDirectionChange,
              onFitCurrentPage: continuousScroll.fitCurrentPage,
            }
          : null,
      [
        activeNotebook,
        effectiveNotebookLayoutMode,
        effectiveNotebookCenterSize,
        effectiveNotebookDirection,
        handleNotebookLayoutModeChange,
        handleNotebookCenterSizeChange,
        handleNotebookLayoutDirectionChange,
        continuousScroll.fitCurrentPage,
      ]
    );
    const menuSectionsWithNotebookLayout = useMemo(
      () =>
        notebookLayoutSwitcherProps
          ? injectNotebookLayoutMenuItems(
              menuSections,
              buildNotebookLayoutMenuItems(notebookLayoutSwitcherProps, t)
            )
          : menuSections,
      [menuSections, notebookLayoutSwitcherProps, t]
    );
    const notebookLayoutSwitcherElement = notebookLayoutSwitcherProps ? (
      <NotebookLayoutSwitcher {...notebookLayoutSwitcherProps} />
    ) : null;

    const handleNoteinkUpgradeAccept = useCallback(() => {
      const doc = activeDocument;
      const trigger = noteinkUpgrade.trigger;
      setNoteinkUpgrade({ open: false, trigger: null });
      if (!doc) return;
      documentStoreActions.setDocuments((prev) =>
        prev.map((d) => {
          if (d.id !== doc.id) return d;
          // One-way switch: the save target flips to .noteink. The existing
          // .ink file is never modified in place (DESIGN.md §1.2).
          const notebook =
            d.notebook ??
            createNotebookFromInkDocument({ name: d.name, dimensions: d.dimensions });
          const next: NotebookDocumentMeta =
            trigger === 'page-2'
              ? appendNotebookPage(notebook, d.dimensions).meta
              : notebook;
          return { ...d, notebook: next };
        })
      );
      showToast(t('Document will save as .noteink'));
    }, [activeDocument, noteinkUpgrade.trigger, showToast, t]);

    const handleNoteinkUpgradeDismiss = useCallback(() => {
      const doc = activeDocument;
      if (doc) noteinkUpgradeDismissedRef.current.add(doc.id);
      setNoteinkUpgrade({ open: false, trigger: null });
    }, [activeDocument]);

    // ---- TASK-214 — Hybrid PDF export (notebook chrome action) ----
    // Shown only when the document is a notebook or has PdfLinked layers.
    const canExportHybridPdf =
      hasOpenDocument && (activeNotebook != null || hasPdfLinkedLayers(layers));

    // INK-NB-VEC — export progress + cancel. `exportProgress` drives the
    // ExportProgressDialog; `exportAbortRef` holds the per-export
    // AbortController so Cancel aborts cleanly between pages (no partial file).
    const [exportProgress, setExportProgress] = useState<{ done: number; total: number } | null>(
      null
    );
    const exportAbortRef = useRef<AbortController | null>(null);

    const handleExportHybridPdf = useCallback(async () => {
      const doc = activeDocument;
      const notebook = doc?.notebook ?? null;
      if (!doc || !notebook) {
        showToast(t('Hybrid PDF export requires a notebook document'));
        return;
      }
      const controller = new AbortController();
      exportAbortRef.current = controller;
      setExportProgress({ done: 0, total: notebook.pages.length });
      try {
        // INK-NB-VEC — the runner loads hybridPdfExport + pdf-lib lazily
        // (Invariant 1), wires BOTH deps (computePageStrokeOverlay +
        // capturePageInkRaster) and the options (inkOcg / abortSignal /
        // onProgress). Single-page Canvas mode never reaches here.
        const result = await runNotebookHybridPdfExport({
          docId: doc.id,
          notebook,
          layers,
          readSourceBytes: (sourceId) => webDocumentStorage.readPdfSourceBytes(doc.id, sourceId),
          readPageInk: (id, pageId) => webDocumentStorage.readPageInk(id, pageId),
          signal: controller.signal,
          onProgress: (done, total) => setExportProgress({ done, total }),
        });
        // Browser file download.
        const blob = new Blob([result.bytes as BlobPart], {
          type: 'application/pdf',
        });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `${doc.name || 'notebook'}.pdf`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        showToast(
          t('Hybrid PDF exported ({pages} pages)', { pages: result.pageCount })
        );
        if (result.rasterLimitations.length > 0) {
          showToast(
            t('Raster ink on {count} page(s) could not be captured on web and was skipped.', {
              count: result.rasterLimitations.length,
            })
          );
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'HybridPdfExportAbortError') {
          // Clean cancel: the service threw between pages, before writing any
          // partial file — nothing was saved.
          showToast(t('Hybrid PDF export cancelled'));
        } else {
          showToast(
            t('Hybrid PDF export failed: {reason}', {
              reason: err instanceof Error ? err.message : String(err),
            })
          );
        }
      } finally {
        exportAbortRef.current = null;
        setExportProgress(null);
      }
    }, [activeDocument, layers, showToast, t]);

    const handleExportProgressCancel = useCallback(() => {
      exportAbortRef.current?.abort();
    }, []);

    // Global touch gesture controller for palettes (2-finger palette tap, 3-finger navigator tap,
    // Limit Touch Operation on palettes, and touch-triggered Clear Layer).
    useTouchPaletteController({
      onUndo: handleUndo,
      onRedo: redo,
      onResetZoom: resetZoomAndCenter,
      onZoomActualSize: handleZoomActualSize,
      onResetRotation: resetRotation,
      onResetViewFlip: resetViewFlip,
      onFlipHorizontal: toggleFlipHorizontal,
      onFlipVertical: toggleFlipVertical,
      onClearLayer: handleClearActiveLayer,
    });

    const commandHandlers = useMemo<WorkspaceCommandHandlers>(
      () => ({
        canUndo: hasOpenDocument && canUndo,
        canRedo: hasOpenDocument && canRedo,
        onUndo: handleUndo,
        onRedo: redo,
        onSave: handleSave,
        onSaveIncremental: handleSaveIncremental,
        onSaveAs: handleSaveAs,
        onNewLayer: handleNewRasterLayer,
        onDuplicateLayer: handleDuplicateActiveLayer,
        onClearLayer: handleClearActiveLayer,
        onMergeDown: handleMergeDown,
        onFlipHorizontal: toggleFlipHorizontal,
        onFlipVertical: toggleFlipVertical,
        flipX,
        flipY,
        onToggleValueCheck: handleToggleValueCheck,
        valueCheckEnabled,
        onResetZoom: resetZoomAndCenter,
        onResetZoomTo100: handleZoomActualSize,
        onResetRotation: resetRotation,
        onTransform: canvasProps.onTransformSelection,
        onDeselect: canvasProps.onDeselect,
        onSwapColors: handleSwapColors,
        onToggleTransparentColor: handleToggleTransparentColor,
        hasOpenDocument,
      }),
      [
        hasOpenDocument,
        canUndo,
        canRedo,
        handleUndo,
        redo,
        handleSave,
        handleSaveIncremental,
        handleSaveAs,
        handleNewRasterLayer,
        handleDuplicateActiveLayer,
        handleClearActiveLayer,
        handleMergeDown,
        toggleFlipHorizontal,
        toggleFlipVertical,
        flipX,
        flipY,
        handleToggleValueCheck,
        valueCheckEnabled,
        resetZoomAndCenter,
        handleZoomActualSize,
        resetRotation,
        canvasProps.onTransformSelection,
        canvasProps.onDeselect,
        handleSwapColors,
        handleToggleTransparentColor,
      ]
    );

    const handleRotateLeft = useCallback(() => {
      canvasProps.navigation.rotateBy?.(-15);
    }, [canvasProps.navigation]);

    const handleRotateRight = useCallback(() => {
      canvasProps.navigation.rotateBy?.(15);
    }, [canvasProps.navigation]);

    const studio3DProps = useMemo(
      () => ({
        hasOpenDocument,
        dimensions,
        onInsertRasterLayer: canvasProps.onInsertRasterLayer,
        showToast,
      }),
      [canvasProps.onInsertRasterLayer, dimensions, hasOpenDocument, showToast]
    );

    const navigatorProps = useMemo(
      () => ({
        viewportRef: canvasProps.viewportRef,
        navigation: canvasProps.navigation,
        dimensions,
        layers: canvasProps.layers,
        showCheckerboard,
        zoom,
        rotation,
        flipX,
        flipY,
        activeLayerId: canvasProps.activeLayerId,
        onZoomIn: zoomIn,
        onZoomOut: zoomOut,
        onFitToScreen: resetZoomAndCenter,
        onZoomActualSize: handleZoomActualSize,
        onRotateLeft: handleRotateLeft,
        onRotateRight: handleRotateRight,
        onResetRotation: resetRotation,
        onToggleFlipHorizontal: toggleFlipHorizontal,
        onToggleFlipVertical: toggleFlipVertical,
        // Continuous Scroll — Canvas Navigator renders the [n-1, n, n+1] World-Space
        // strip centered on the anchor page (undefined → single-page mode unchanged).
        worldNav:
          continuousScroll.enabled &&
          continuousScroll.worldLayout &&
          continuousScroll.activeRect &&
          continuousScroll.anchorPageIndex != null
            ? {
                layout: continuousScroll.worldLayout,
                activeRect: continuousScroll.activeRect,
                anchorPageIndex: continuousScroll.anchorPageIndex,
                activePageIndex: continuousScroll.activeRect.index,
                loadPagePreview: continuousScroll.loadPagePreview,
              }
            : undefined,
      }),
      [
        canvasProps.viewportRef,
        canvasProps.navigation,
        canvasProps.layers,
        canvasProps.activeLayerId,
        dimensions,
        showCheckerboard,
        zoom,
        rotation,
        flipX,
        flipY,
        zoomIn,
        zoomOut,
        resetZoomAndCenter,
        handleZoomActualSize,
        handleRotateLeft,
        handleRotateRight,
        resetRotation,
        toggleFlipHorizontal,
        toggleFlipVertical,
        continuousScroll.enabled,
        continuousScroll.worldLayout,
        continuousScroll.activeRect,
        continuousScroll.anchorPageIndex,
        continuousScroll.loadPagePreview,
      ]
    );

    const layerSidebarProps = useMemo(
      () => ({
        hasOpenDocument,
        onNewCanvas: handleOpenNewCanvas,
        onOpenFile: handleTriggerOpenFile,
        colorMode,
        historyList: hasOpenDocument ? historyList : [],
        historyIndex: hasOpenDocument ? historyIndex : -1,
        onJumpToHistory: jumpToHistoryIndex,
        canUndo: hasOpenDocument && canUndo,
        canRedo: hasOpenDocument && canRedo,
        onUndo: handleUndo,
        onRedo: redo,
        layers: hasOpenDocument ? layers : [],
        activeLayerId: hasOpenDocument ? activeLayerId : '',
        selectedLayerIds: hasOpenDocument ? selectedLayerIds : [],
        onSelectLayer: setActiveLayerId,
        onToggleLayerSelection: toggleLayerSelection,
        onGroupSelectedLayers: handleGroupSelectedLayers,
        onDeleteSelectedLayers: handleDeleteSelectedLayers,
        onAddLayer: handleAddLayer,
        onOpen3DLayer: hasOpenDocument ? handleOpen3DLayer : undefined,
        onDuplicateLayer: duplicateLayer,
        onDeleteLayer: handleDeleteLayer,
        onToggleVisibility: handleToggleVisibility,
        soloLayerId,
        onSoloLayer: handleSoloLayer,
        onExitSoloLayer: handleExitSoloLayer,
        onSetLayerColorLabel: setLayerColorLabel,
        onSetBackgroundColor: setBackgroundColor,
        onSetOpacity: handleSetOpacity,
        onSetBlendMode: setBlendMode,
        onToggleLock: toggleLock,
        onToggleOwnerLock: toggleOwnerLock,
        isCollabActive: Boolean(isCollabConnected || isCollabReconnecting),
        onToggleAlphaLock: toggleAlphaLock,
        onToggleClipping: toggleClipping,
        onToggleCollapse: toggleCollapse,
        onRenameLayer: handleRenameLayer,
        onMoveLayer: moveLayer,
        onMoveLayerToFolder: moveLayerToFolder,
        onReorderLayers: reorderLayers,
        onToggleReferenceLayer: handleToggleReferenceLayer,
        onToggleTone: toggleTone,
        onSetToneSettings: setToneSettings,
        onCreateToneLayer: canvasProps.onFillScreentone,
        onToggleLayerColor: toggleLayerColor,
        onSetLayerColor: setLayerColor,
        onSetLayerSubColor: setLayerSubColor,
        onSetLayerExpressionColor: setLayerExpressionColor,
        onSetLayerMonoThreshold: setLayerMonoThreshold,
        onSetLayerMonoExpressMode: setLayerMonoExpressMode,
        onApplyExpressionColor: handleApplyExpressionColor,
        onApplyLayerColor: handleApplyLayerColor,
        activeEditTarget,
        onSelectEditTarget: documentStoreActions.setActiveEditTarget,
        onAddLayerMask: addLayerMask,
        onRemoveLayerMask: removeLayerMask,
        onToggleLayerMask: toggleLayerMask,
        onToggleMaskLinked: toggleMaskLinked,
        onOpenAdjustmentModal: handleOpenAdjustmentModal,
        onOpenLayerStylesModal: handleOpenLayerStylesModal,
        onEditVectorLayer,
        onRasterizeLayer,
        onMergeFolder,
        onMergeDown: handleMergeDown,
        onSelectLayerPixels,
        onTransformLayer: canvasProps.onTransformSelection,
        // TASK-214 — PdfLinked layer controls + creation (notebook chrome).
        onUpdatePdfLinkedLayer: hasOpenDocument ? handleUpdatePdfLinkedLayer : undefined,
        onAddPdfLinkedLayer: hasOpenDocument ? handleAddPdfLinkedLayer : undefined,
        pdfSourcePageCount: activeNotebook?.sources[0]?.pageCount,
        externalFileDropIndicator:
          externalFileDropTarget?.zone === 'layers'
            ? {
                active: true,
                targetLayerId: externalFileDropTarget.targetLayerId,
                position: externalFileDropTarget.position,
              }
            : null,
      }),
      [
        hasOpenDocument,
        handleOpenNewCanvas,
        handleTriggerOpenFile,
        colorMode,
        historyList,
        historyIndex,
        jumpToHistoryIndex,
        canUndo,
        canRedo,
        handleUndo,
        redo,
        layers,
        activeLayerId,
        selectedLayerIds,
        setActiveLayerId,
        toggleLayerSelection,
        handleGroupSelectedLayers,
        handleDeleteSelectedLayers,
        handleAddLayer,
        handleOpen3DLayer,
        duplicateLayer,
        handleDeleteLayer,
        handleToggleVisibility,
        soloLayerId,
        handleSoloLayer,
        handleExitSoloLayer,
        setLayerColorLabel,
        setBackgroundColor,
        handleSetOpacity,
        setBlendMode,
        toggleLock,
        toggleOwnerLock,
        isCollabConnected,
        isCollabReconnecting,
        toggleAlphaLock,
        toggleClipping,
        toggleCollapse,
        handleRenameLayer,
        moveLayer,
        moveLayerToFolder,
        reorderLayers,
        handleToggleReferenceLayer,
        toggleTone,
        setToneSettings,
        canvasProps.onFillScreentone,
        toggleLayerColor,
        setLayerColor,
        setLayerSubColor,
        setLayerExpressionColor,
        setLayerMonoThreshold,
        setLayerMonoExpressMode,
        handleApplyExpressionColor,
        handleApplyLayerColor,
        activeEditTarget,
        addLayerMask,
        removeLayerMask,
        toggleLayerMask,
        toggleMaskLinked,
        handleOpenAdjustmentModal,
        handleOpenLayerStylesModal,
        onEditVectorLayer,
        onRasterizeLayer,
        onMergeFolder,
        handleMergeDown,
        onSelectLayerPixels,
        canvasProps.onTransformSelection,
        externalFileDropTarget,
        handleUpdatePdfLinkedLayer,
        handleAddPdfLinkedLayer,
        activeNotebook,
      ]
    );

    const isTransformActive = Boolean(canvasProps.transformSession?.active);
    const lastTransformBlockedToastRef = useRef<number>(0);

    const handleTransformBlockedInteraction = useCallback(() => {
      const now = Date.now();
      if (now - lastTransformBlockedToastRef.current > 350) {
        lastTransformBlockedToastRef.current = now;
        showToast(t('Finish or cancel the current transform first'));
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('ink:transform-attention'));
      }
    }, [showToast, t]);

    const handleBlockedBarEvent = useCallback(
      (e: React.SyntheticEvent) => {
        if (!isTransformActive) return;
        e.preventDefault();
        e.stopPropagation();
        handleTransformBlockedInteraction();
      },
      [isTransformActive, handleTransformBlockedInteraction]
    );

    const autoActionProps = useMemo(
      () =>
        onPlayAutoAction
          ? {
              hasOpenDocument,
              onPlayAction: onPlayAutoAction,
              showToast,
            }
          : undefined,
      [hasOpenDocument, onPlayAutoAction, showToast]
    );

    return (
      <div
        className="flex flex-col w-full h-full overflow-hidden bg-ui-void text-ui-primary font-ui-sans gap-px app-root-container"
        data-theme={themePreset}
        data-accent={modernAccent}
        data-focus-mode={String(isFocusModeActive)}
      >
        {/* Hidden File Inputs */}
        <input
          ref={fileInputRef}
          type="file"
          accept=".ink,.psd,.psb,.clip,.csp,.lip,.png,.jpg,.jpeg,.webp,.bmp,.gif,.svg,.inkb,.sut,.sutg,.sora"
          onChange={handleFileInputChange}
          className="hidden"
        />
        <input
          ref={pasteFileInputRef}
          type="file"
          accept=".png,.jpg,.jpeg,.webp,.bmp,.gif,.svg,.ico,image/*"
          onChange={handlePasteFileInputChange}
          className="hidden"
        />
        <input
          ref={import3DFileInputRef}
          type="file"
          accept=".glb,.gltf,.obj"
          onChange={handleImport3DFileInputChange}
          className="hidden"
        />

        <AppearanceRootSync />
        <LinuxWindowIntegration />
        <MacNativeMenuSync
          menuSections={menuSections}
          isTransformActive={isTransformActive}
          onTransformBlocked={handleTransformBlockedInteraction}
        />

        {/* Consolidated Single Slim 36px Header Bar (retracted in Focus Mode when hideHeaderInFocus is on) */}
        {!hideHeaderNow && (
          <Header
            canUndo={hasOpenDocument && canUndo}
            canRedo={hasOpenDocument && canRedo}
            onUndo={handleUndo}
            onRedo={redo}
            zoom={zoom}
            onZoomIn={zoomIn}
            onZoomOut={zoomOut}
            onResetZoom={resetZoomAndCenter}
            rotation={rotation}
            onResetRotation={resetRotation}
            flipX={flipX}
            flipY={flipY}
            onToggleFlipHorizontal={toggleFlipHorizontal}
            onToggleFlipVertical={toggleFlipVertical}
            onResetViewFlip={resetViewFlip}
            valueCheckEnabled={valueCheckEnabled}
            onToggleValueCheck={handleToggleValueCheck}
            dimensions={dimensions}
            colorMode={colorMode}
            menuSections={menuSectionsWithNotebookLayout}
            hasOpenDocument={hasOpenDocument}
            notebookLayoutSwitcher={notebookLayoutSwitcherElement}
            documents={documents}
            activeDocumentId={activeDocumentId}
            onSelectDocument={handleSelectDocument}
            onCloseDocument={handleCloseDocument}
            onNewDocument={handleOpenNewCanvas}
            onRenameDocument={handleRenameDocument}
            commandHandlers={commandHandlers}
            isCollabConnected={isCollabConnected}
            isCollabReconnecting={isCollabReconnecting}
            collabPeerCount={collabPeerCount}
            onOpenCollabModal={onOpenCollabModal}
            isFocusMode={isFocusModeActive}
            onToggleFocusMode={handleToggleFocusMode}
            isAppearanceStudioOpen={isAppearanceStudioOpen}
            onToggleAppearanceStudio={handleToggleAppearanceStudio}
            onOpenSettings={handleOpenSettings}
            isSearchCommandsOpen={isSearchCommandsOpen}
            onToggleSearchCommands={handleToggleSearchCommands}
            searchCommandsShortcut={searchCommandsShortcut}
            themePreset={themePreset}
            softProofSettings={softProofSettings}
            appView={appView}
            onSelectAppView={handleSelectAppView}
            isTransformActive={isTransformActive}
            onTransformBlocked={handleTransformBlockedInteraction}
          />
        )}

        {/* Optional Single-Row Contextual Tool Options Bar (retracted in Focus Mode) */}
        {hasOpenDocument && appView === 'workspace' && !palettesHidden && (
          <ToolOptionsBar
            activeLayerType={layers.find((l) => l.id === activeLayerId)?.type}
            onDeselect={canvasProps.onDeselect}
            onTransformSelection={canvasProps.onTransformSelection}
            onInvertSelection={canvasProps.onInvertSelection}
            onExpandSelection={canvasProps.onExpandSelection}
            onContractSelection={canvasProps.onContractSelection}
            onFeatherSelection={canvasProps.onFeatherSelection}
            onFlipHorizontal={toggleFlipHorizontal}
            onFlipVertical={toggleFlipVertical}
            onResetRotation={resetRotation}
            isTransformActive={isTransformActive}
            onApplyTransform={canvasProps.onApplyTransform}
            onCancelTransform={canvasProps.onCancelTransform}
          />
        )}

        {/* Main Workspace */}
        <div
          data-chrome-workspace-frame="true"
          className="flex flex-1 min-h-0 overflow-hidden relative gap-px bg-ui-void"
        >
          {appView === 'workspace' && !hasOpenDocument ? (
            <EmptyWorkspace onNewDocument={handleOpenNewCanvas} onOpenFile={handleTriggerOpenFile} />
          ) : !hasOpenDocument || appView === 'home' ? (
            <WelcomeScreen
              userName={userName}
              onNewDocument={handleOpenNewCanvas}
              onCreateQuickCanvas={handleCreateNewCanvas}
              onOpenFile={handleTriggerOpenFile}
              onSelectRecentDocument={handleSelectWelcomeDocument}
              onOpenSavedDocument={handleOpenSavedDocument}
              showToast={showToast}
              themePreset={themePreset}
            />
          ) : (
            <DockWorkspace
              themePreset={themePreset}
              colorMode={colorMode}
              commandHandlers={commandHandlers}
              menuSections={menuSections}
              onDeselect={canvasProps.onDeselect}
              onTransformSelection={canvasProps.onTransformSelection}
              onClearSelection={canvasProps.onClearSelection}
              onDeleteOutsideSelection={canvasProps.onDeleteOutsideSelection}
              onCutSelection={canvasProps.onCutSelection}
              onCopySelection={canvasProps.onCopySelection}
              onPasteSelection={canvasProps.onPasteSelection}
              onMoveSelectionToNewLayer={canvasProps.onMoveSelectionToNewLayer}
              onExpandSelection={canvasProps.onExpandSelection}
              onContractSelection={canvasProps.onContractSelection}
              onFeatherSelection={canvasProps.onFeatherSelection}
              onInvertSelection={canvasProps.onInvertSelection}
              onToggleTransparentColor={handleToggleTransparentColor}
              layerSidebarProps={layerSidebarProps}
              navigatorProps={navigatorProps}
              studio3DProps={studio3DProps}
              autoActionProps={autoActionProps}
              bottomChrome={
                hasOpenDocument &&
                (activeNotebook != null ||
                  (activeDocument?.notebook?.pages.length ?? 0) > 0 ||
                  hasPdfLinkedLayers(layers)) ? (
                  <div
                    data-testid="notebook-bottom-chrome"
                    className="relative z-20 shrink-0 bg-ui-header"
                  >
                    {/* TASK-214 — PDF text selection + Finger Pan toggle (notebook chrome).
                        Finger Pan (Pen-Only Draw) defaults to ON in notebook/PDF mode and lets
                        users toggle back to finger drawing. Text Select stays visible only
                        when the document has PdfLinked layers. */}
                    {(() => {
                      const isNotebookOrPdf =
                        activeNotebook != null ||
                        (activeDocument?.notebook?.pages.length ?? 0) > 0 ||
                        hasPdfLinkedLayers(layers);
                      const effectiveTouchPanOnly = resolveEffectiveTouchPanOnly(
                        touchPanOnlySetting,
                        isNotebookOrPdf
                      );
                      return (
                        <div
                          data-testid="pdf-text-select-toggle"
                          className="relative z-20 flex items-center gap-1.5 px-2 py-1 bg-ui-header border-t border-ui-subtle shrink-0"
                        >
                          <button
                            type="button"
                            data-testid="touch-pan-only-toggle-button"
                            aria-pressed={effectiveTouchPanOnly}
                            onClick={() => {
                              const current = useUiStore.getState().appSettings;
                              uiStoreActions.updateAppSettings({
                                ...current,
                                touchPanOnly: !effectiveTouchPanOnly,
                              });
                            }}
                            title={
                              effectiveTouchPanOnly
                                ? t('Finger pan enabled (pen-only draw). Click to allow finger drawing.')
                                : t('Finger pan disabled (finger draws). Click to pan with one finger.')
                            }
                            className={`px-2 py-0.5 rounded-ui-xs text-[10px] font-ui-mono transition-colors cursor-pointer border ${
                              effectiveTouchPanOnly
                                ? 'bg-ui-accent-subtle border-ui-accent text-ui-primary'
                                : 'bg-ui-input border-ui-subtle text-ui-muted hover:text-ui-primary'
                            }`}
                          >
                            {effectiveTouchPanOnly ? t('Finger Pan: ON') : t('Finger Pan: OFF')}
                          </button>
                          {hasPdfLinkedLayers(layers) && (
                            <button
                              type="button"
                              data-testid="pdf-text-select-mode-button"
                              aria-pressed={pdfTextSelectMode}
                              onClick={() => setPdfTextSelectMode((v) => !v)}
                              title={pdfTextSelectMode ? t('Disable PDF text selection') : t('Enable PDF text selection')}
                              className={`px-2 py-0.5 rounded-ui-xs text-[10px] font-ui-mono transition-colors cursor-pointer border ${
                                pdfTextSelectMode
                                  ? 'bg-ui-accent-subtle border-ui-accent text-ui-primary'
                                  : 'bg-ui-input border-ui-subtle text-ui-muted hover:text-ui-primary'
                              }`}
                            >
                              {pdfTextSelectMode ? t('Text Select: ON') : t('Text Select: OFF')}
                            </button>
                          )}
                        </div>
                      );
                    })()}

                    {/* TASK-214 — notebook page navigation / thumbnail chrome.
                        Visible only when the document is a notebook or has >1 page
                        (§6: single-page canvases keep the current chrome). */}
                    <NotebookPageNav
                      notebook={activeNotebook}
                      visible={
                        activeNotebook != null ||
                        (activeDocument?.notebook?.pages.length ?? 0) > 1
                      }
                      // Continuous Scroll — the indicator follows the ANCHOR page
                      // (hysteresis-resolved during pans); clicks pan the camera
                      // to the target page's World rect instead of resetting it.
                      anchorPageIndex={
                        continuousScroll.enabled ? continuousScroll.anchorPageIndex : null
                      }
                      onSelectPage={
                        continuousScroll.enabled
                          ? continuousScroll.jumpToPage
                          : handleSelectNotebookPage
                      }
                      onAddPage={handleAddNotebookPage}
                      onExportPdf={canExportHybridPdf ? handleExportHybridPdf : undefined}
                      badge={<NotebookSourceBadge notebook={activeNotebook} />}
                    />
                  </div>
                ) : null
              }
              pagesProps={pagesProps}
              isTransformActive={isTransformActive}
              onTransformBlocked={handleTransformBlockedInteraction}
              statusBar={
                showStatusBar && !palettesHidden ? (
                  <div
                    aria-disabled={isTransformActive || undefined}
                    onPointerDownCapture={isTransformActive ? handleBlockedBarEvent : undefined}
                    onClickCapture={isTransformActive ? handleBlockedBarEvent : undefined}
                    className={`transition-opacity ${
                      isTransformActive ? 'opacity-45 cursor-not-allowed' : ''
                    }`}
                  >
                    <StatusBarContainer
                      zoom={zoom}
                      rotation={rotation}
                      onResetRotation={resetRotation}
                      onResetZoomTo100={handleZoomActualSize}
                    />
                  </div>
                ) : null
              }
            >
              {showDocumentTabs && !palettesHidden && (
                <div
                  aria-disabled={isTransformActive || undefined}
                  onPointerDownCapture={isTransformActive ? handleBlockedBarEvent : undefined}
                  onClickCapture={isTransformActive ? handleBlockedBarEvent : undefined}
                  className={`transition-opacity ${
                    isTransformActive ? 'opacity-45 cursor-not-allowed' : ''
                  }`}
                >
                  <DocumentTabBar
                    documents={documents}
                    activeDocumentId={activeDocumentId}
                    onSelectDocument={handleSelectDocument}
                    onCloseDocument={handleCloseDocument}
                    onNewDocument={handleOpenNewCanvas}
                    onRenameDocument={handleRenameDocument}
                    themePreset={themePreset}
                  />
                </div>
              )}

              <div
                data-chrome-canvas-stage="true"
                className="flex flex-col flex-1 min-w-0 min-h-0 overflow-hidden relative bg-ui-canvas-matte"
              >
                <CanvasAreaContainer
                  {...canvasProps}
                  // Continuous Scroll — pen/mouse pointerdown on a visible
                  // neighbor page seamlessly activates it (0-px frozen view).
                  onNeighborPointerDown={
                    continuousScroll.enabled
                      ? continuousScroll.handleNeighborPointerDown
                      : undefined
                  }
                  pdfTextSelectMode={pdfTextSelectMode}
                  commandHandlers={commandHandlers}
                  onResetZoom={resetZoomAndCenter}
                  isExternalFileDropActive={
                    externalFileDropTarget?.zone === 'canvas' ||
                    externalFileDropTarget?.zone === '3d-stage'
                  }
                  externalFileDropKind={
                    externalFileDropTarget?.zone === 'canvas' ||
                    externalFileDropTarget?.zone === '3d-stage'
                      ? externalFileDropTarget.payloadKind
                      : undefined
                  }
                />
                {collabRoomOverlayProps &&
                  (collabRoomOverlayProps.isConnected || collabRoomOverlayProps.isReconnecting) && (
                    <React.Suspense fallback={null}>
                      <LazyCollabRoomOverlay {...collabRoomOverlayProps} />
                    </React.Suspense>
                  )}
              </div>
            </DockWorkspace>
          )}
        </div>

        <AppearanceStudioLazyHost showToast={showToast} />

        <SearchCommandsLazyHost
          menuSections={menuSections}
          onOpenCollabModal={onOpenCollabModal}
          showToast={showToast}
        />

        {/* TASK-214 — one-way .ink → .noteink upgrade prompt (§1.2). */}
        <NoteinkUpgradePrompt
          open={noteinkUpgrade.open}
          trigger={noteinkUpgrade.trigger}
          documentName={activeDocument?.name}
          onAccept={handleNoteinkUpgradeAccept}
          onDismiss={handleNoteinkUpgradeDismiss}
        />

        {/* INK-NB-VEC — Hybrid PDF export progress & cancel. */}
        <ExportProgressDialog
          open={exportProgress != null}
          done={exportProgress?.done ?? 0}
          total={exportProgress?.total ?? 0}
          onCancel={handleExportProgressCancel}
        />

        {children}
      </div>
    );
  }
);

AppShell.displayName = 'AppShell';
