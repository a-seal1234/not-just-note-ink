import React, { useState, useRef, useCallback } from 'react';
import { t } from '../i18n';
import { useDocumentStore, useToolStore, useUiStore, useWorkspaceStore, uiStoreActions } from '../stores';
import { hasPdfLinkedLayers } from '../types/editor';
import { resolveSelectionCombineMode } from '../utils/toolParams';
import { isActiveLayerHiddenOnEmptyFrame } from '../utils/animationEngine';
import { isInSymbol } from '../utils/layerSymbols';
import { usesFillBrush } from '../types/editor';
import { FloatingBrushPill } from './FloatingBrushPill';
import { CanvasResizeMarqueeBackdrop } from './CanvasResizeOverlay';
import { PdfLinkedOverlay } from './PdfLinkedOverlay';
import { CameraFrameBackdrop } from './CameraFrameOverlay';
import { LayerMotionBackdrop } from './LayerMotionOverlay';
import { ToneMoveBackdrop } from './tone/ToneMoveBackdrop';
import {
  CanvasAreaProps,
  SelectionCombineCursorMode,
  extractCoalescedEvents,
  getCursorStyle,
} from './canvasArea/types';
import { useCanvasEffects } from './canvasArea/useCanvasEffects';
import { useCompositorViewport } from './canvasArea/useCompositorViewport';
import { useCanvasPointerHandlers } from './canvasArea/useCanvasPointerHandlers';
import { useWasmCanvasMount } from './canvasArea/useWasmCanvasMount';
import { WebEngineStatusBanner } from './canvasArea/WebEngineStatusBanner';
import { WebEngineErrorOverlay } from './canvasArea/WebEngineErrorOverlay';
import { CanvasArtboardOverlays } from './canvasArea/CanvasArtboardOverlays';
import { VectorLivePreview } from './canvasArea/VectorLivePreview';
import { CanvasViewportHud } from './canvasArea/CanvasViewportHud';
import { NativeEngineRecoveryBanner } from './canvasArea/NativeEngineRecoveryBanner';
import { GpuCrashFallbackNotice } from './canvasArea/GpuCrashFallbackNotice';
import { NotebookFocusOverlay } from './NotebookFocusOverlay';
import { useNativeEngineViewport } from '../hooks/useNativeEngineViewport';
import { ModifierAction } from '../types/settings';
import {
  isSelectionCombineTool,
  resolveHeldKeyModifierAction,
} from '../utils/shortcutManager';

export { extractCoalescedEvents };

export const CanvasArea: React.FC<CanvasAreaProps> = React.memo((props) => {
  const {
    viewportRef,
    onViewportReady,
    dimensions,
    brushSettings,
    onUpdateBrushSettings,
    zoom,
    pan,
    rotation,
    flipX = false,
    flipY = false,
    navigation,
    onNeighborPointerDown,
    isSpaceDown,
    heldModifierAction = 'none',
    isRotateModifier,
    isPanning,
    isRotating,
    isZoomDragging = false,
    onStartPan,
    onStartRotate,
    onStartZoomDrag,
    onSampleColor,
    onUndo,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    layers,
    showCheckerboard = true,
    showCanvasShadow = false,
    hasOpenDocument = true,
    tool = 'brush',
    fillSettings,
    onUpdateFillSettings,
    liquifySettings,
    onUpdateLiquifySettings,
    retouchSettings,
    onUpdateRetouchSettings,
    primaryColor = '#000000',
    onSwapColors,
    showCursorCoordinates = false,
    showPressureInStatusBar = false,
    animationTimeline = null,
    softProofSettings,
    valueCheckEnabled = false,
    activeLayerId,
    colorMode = 'color',
  } = props;

  const isResizeCanvasOpen = useUiStore((s) => s.isResizeCanvasModalOpen);
  const modifierKeys = useUiStore((s) => s.appSettings.modifierKeys);
  const activeEditTarget = useDocumentStore((s) => s.activeEditTarget);
  const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
  const palettesHidden = useWorkspaceStore((s) => s.palettesHidden);
  const hasPdfLayers = hasPdfLinkedLayers(layers);
  const [pdfPageSizes, setPdfPageSizes] = useState<
    Record<string, { widthPt: number; heightPt: number }>
  >({});
  const handlePdfPageSizeResolved = useCallback(
    (sourceId: string, pageIndex: number, size: { widthPt: number; heightPt: number }) => {
      const key = `${sourceId}:${pageIndex}`;
      setPdfPageSizes((prev) => {
        const cur = prev[key];
        if (cur && cur.widthPt === size.widthPt && cur.heightPt === size.heightPt) {
          return prev;
        }
        return { ...prev, [key]: size };
      });
    },
    []
  );

  const activeLayer = Array.isArray(layers)
    ? layers.find((l) => l.id === activeLayerId)
    : undefined;
  const isMaskMode = activeEditTarget === 'mask' && Boolean(activeLayer?.hasMask || activeLayer?.maskCanvas);

  // Dynamic cursor dimensions according to brush tip shape, aspect ratio, and thickness
  const liveCamera = navigation
    ? navigation.getCameraState()
    : { pan, zoom, rotation, flipX, flipY };
  const liveZoom = liveCamera.zoom;
  const livePan = liveCamera.pan;
  const liveRotation = liveCamera.rotation;
  const liveFlipX = liveCamera.flipX;
  const liveFlipY = liveCamera.flipY;

  // Dynamic on-canvas brush resizing via configured modifier (default Ctrl + Alt + Drag or Shift + Alt + Drag)
  const [isResizingBrush, setIsResizingBrush] = useState(false);
  const [quickPalettePos, setQuickPalettePos] = useState<{ x: number; y: number } | null>(null);
  const resizeOriginRef = useRef<{ clientX: number; clientY: number }>({ clientX: 0, clientY: 0 });
  const resizeStartSettingsRef = useRef<{ size: number; hardness: number }>({
    size: brushSettings.size,
    hardness: brushSettings.hardness ?? 1.0,
  });

  const artboardRef = useRef<HTMLDivElement | null>(null);

  const isTransformActive = Boolean(props.transformSession?.active);
  const effectiveTool = isTransformActive ? 'transform' : tool;

  const hasRawModifierFlags =
    props.isCtrlDown !== undefined || props.isAltDown !== undefined;
  const effectiveHeldModifierAction: ModifierAction = hasRawModifierFlags
    ? resolveHeldKeyModifierAction(
        {
          ctrl: Boolean(props.isCtrlDown),
          shift: Boolean(props.isShiftDown),
          alt: Boolean(props.isAltDown),
          space: Boolean(isSpaceDown),
        },
        modifierKeys,
        isResizeCanvasOpen ? undefined : effectiveTool
      )
    : heldModifierAction;
  const effectiveIsRotateModifier = hasRawModifierFlags
    ? effectiveHeldModifierAction === 'rotate'
    : isRotateModifier;
  const selectionMode = useToolStore((s) => s.selectionMode);
  const selectionCombineMode: SelectionCombineCursorMode =
    !isResizeCanvasOpen &&
    isSelectionCombineTool(effectiveTool) &&
    !isSpaceDown &&
    !props.isCtrlDown
      ? resolveSelectionCombineMode(selectionMode, {
          shiftKey: props.isShiftDown,
          altKey: props.isAltDown,
        })
      : 'replace';

  const isNativeBrushOrEraser =
    effectiveTool === 'brush' || effectiveTool === 'decoration' || effectiveTool === 'eraser';
  const {
    nativeActive,
    nativeStrokeOwned,
    onClearNativeCanvas,
  } = useNativeEngineViewport({
    viewportRef,
    navigation,
    dimensions,
    showCheckerboard,
    hasOpenDocument,
    tool: effectiveTool,
    brushSettings,
    primaryColor,
    activeLayer,
    isMaskMode,
    isSquare: isNativeBrushOrEraser && brushSettings.preset === 'square-digital',
    thicknessRatio: isNativeBrushOrEraser ? (brushSettings.thickness ?? 1.0) : 1.0,
    thicknessVertical: Boolean(brushSettings.thicknessVertical && isNativeBrushOrEraser),
    tipAngleDeg: isNativeBrushOrEraser ? (brushSettings.customTipAngle ?? 0) : 0,
    isResizingBrush,
    isSpaceDown,
    isPanning,
    isRotating,
    isZoomDragging,
    isRotateModifier: effectiveIsRotateModifier,
    pan: livePan,
    zoom: liveZoom,
    rotation: liveRotation,
    flipX: liveFlipX,
    flipY: liveFlipY,
  });

  const {
    tipOutline,
    isCustomTip,
    isSquare,
    isCursorRotating,
    cursorOrientationOffsetDeg,
    thicknessRatio,
    cursorWidth,
    cursorHeight,
    totalAngleDeg,
    liveResizePreview,
    cursorConfigRef,
    lastPointerPosRef,
    cursorRingRef,
    pointerStatRef,
    cursorRingActive,
  } = useCanvasEffects({
    viewportRef,
    brushSettings,
    onUpdateBrushSettings,
    fillSettings,
    onUpdateFillSettings,
    liquifySettings,
    onUpdateLiquifySettings,
    retouchSettings,
    onUpdateRetouchSettings,
    tool: effectiveTool,
    activeLayer,
    liveZoom,
    liveRotation,
    liveFlipX,
    liveFlipY,
    isSpaceDown,
    isPanning,
    isRotating,
    isZoomDragging,
    isRotateModifier: effectiveIsRotateModifier,
    hasOpenDocument,
    showCursorCoordinates,
    showPressureInStatusBar,
    heldModifierAction: effectiveHeldModifierAction,
    isResizingBrush,
    setIsResizingBrush,
    quickPalettePos,
    setQuickPalettePos,
    resizeOriginRef,
    resizeStartSettingsRef,
    nativeCanvasActive: nativeActive,
  });

  useCompositorViewport({
    viewportRef,
    onViewportReady,
    artboardRef,
    cursorRingRef,
    cursorConfigRef,
    lastPointerPosRef,
    navigation,
    layers,
    animationTimeline,
    pan,
    zoom,
    rotation,
    flipX,
    flipY,
    livePan,
    liveZoom,
    liveRotation,
    liveFlipX,
    liveFlipY,
    dimensions,
    showCheckerboard,
    showCanvasShadow,
    hasOpenDocument,
    softProofSettings,
    valueCheckEnabled,
    activeLayerId,
    brushOpacity: brushSettings.opacity,
    colorMode,
    nativeCanvasActive: nativeActive,
    editingTextLayerId: props.textSession?.editingLayerId,
  });

  const {
    handleViewportPointerDown,
    handleCanvasPointerDown,
    handleCanvasPointerMove,
    handleCanvasPointerUp,
    handleCanvasPointerCancel,
    handleCanvasLostPointerCapture,
    handleCanvasPointerLeave,
    handleContextMenu,
  } = useCanvasPointerHandlers({
    viewportRef,
    dimensions,
    brushSettings,
    fillSettings,
    liquifySettings,
    retouchSettings,
    tool: effectiveTool,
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
    nativeCanvasActive: nativeActive,
    nativeStrokeOwned,
    onNativeStrokeStart: () => {
      if (!animationTimeline) return;
      if (animationTimeline.symbols?.some((s) => s.layerId === activeLayerId)) {
        uiStoreActions.showToast(t('Choose or add a drawing of the symbol to draw here'));
      } else if (
        !useUiStore.getState().appSettings.autoCreateAnimationCels &&
        !isInSymbol(animationTimeline, layers, activeLayerId) &&
        isActiveLayerHiddenOnEmptyFrame(animationTimeline, activeLayerId, layers)
      ) {
        uiStoreActions.showToast(
          t('This frame is empty. Add a cel or select another layer to draw here')
        );
      }
    },
    activeLayer,
    isMaskMode,
  });

  const cursorStyleBase = {
    isResizingBrush,
    heldModifierAction: effectiveHeldModifierAction,
    isZoomDragging,
    isRotating,
    isRotateModifier: effectiveIsRotateModifier,
    isPanning,
    isSpaceDown,
    isResizeCanvasOpen,
    tool: effectiveTool,
    fillMethod: fillSettings?.method,
    // TASK-214 follow-up: gate `cursor: none` on the custom brush cursor actually
    // being active so a desktop mouse hover (buttons: 0) can never lose the cursor.
    customCursorActive: cursorRingActive,
    selectionCombineMode,
  };

  // Viewport bounds for positioning floating preview
  const viewportRect = isResizingBrush ? viewportRef.current?.getBoundingClientRect() : null;
  const resizePreviewX = viewportRect
    ? resizeOriginRef.current.clientX - viewportRect.left
    : pan.x;
  const resizePreviewY = viewportRect
    ? resizeOriginRef.current.clientY - viewportRect.top
    : pan.y;

  // TASK-208: Web-only WASM canvas mount (no-op on Tauri runtimes). Must run
  // before the no-document early return below so the engine mounts either way.
  useWasmCanvasMount(viewportRef);

  // If no document is open, display an empty canvas workspace
  if (!hasOpenDocument) {
    return (
      <main
        ref={viewportRef}
        className="flex-1 bg-ui-canvas-matte overflow-hidden relative select-none"
      >
        <WebEngineStatusBanner />
        <WebEngineErrorOverlay />
      </main>
    );
  }

  const showFloatingPill =
    !palettesHidden &&
    !isResizeCanvasOpen &&
    !isTransformActive &&
    (effectiveTool === 'brush' ||
      effectiveTool === 'decoration' ||
      effectiveTool === 'eraser' ||
      effectiveTool === 'liquify' ||
      effectiveTool === 'retouch' ||
      effectiveTool === 'select-pen' ||
      effectiveTool === 'select-eraser' ||
      usesFillBrush(effectiveTool, fillSettings));

  const canvasCursorStyle = getCursorStyle({ ...cursorStyleBase, isOverCanvas: true });
  const isNavigationActive =
    isSpaceDown ||
    isPanning ||
    isRotating ||
    isZoomDragging ||
    effectiveIsRotateModifier ||
    effectiveHeldModifierAction === 'pan' ||
    effectiveHeldModifierAction === 'rotate' ||
    effectiveHeldModifierAction === 'zoom-drag';

  const frameBackdropProps = {
    timeline: animationTimeline,
    onUpdateTimeline: props.onUpdateAnimationTimeline,
    dimensions,
    viewportRef,
    navigation,
    view: {
      pan: livePan,
      zoom: liveZoom,
      rotation: liveRotation,
      flipX: liveFlipX,
      flipY: liveFlipY,
    },
    isNavigationActive,
  };

  return (
    <main
      ref={viewportRef}
      data-drop-zone="canvas"
      onPointerDown={handleViewportPointerDown}
      onContextMenu={handleContextMenu}
      className="flex-1 bg-ui-canvas-matte overflow-hidden relative select-none canvas-viewport"
      style={{
        touchAction: 'none',
        ...getCursorStyle({ ...cursorStyleBase, isOverCanvas: false }),
      }}
    >
      <WebEngineStatusBanner />
      <WebEngineErrorOverlay />
      {/* Sleek Floating Pill Slider near Canvas Edge for Brush Size & Opacity */}
      {showFloatingPill && (
        <FloatingBrushPill
          tool={tool}
          brushSettings={brushSettings}
          onUpdateBrushSettings={onUpdateBrushSettings}
          fillSettings={fillSettings}
          onUpdateFillSettings={onUpdateFillSettings}
          liquifySettings={liquifySettings}
          onUpdateLiquifySettings={onUpdateLiquifySettings}
          retouchSettings={retouchSettings}
          onUpdateRetouchSettings={onUpdateRetouchSettings}
          primaryColor={primaryColor}
          onSwapColors={onSwapColors}
          zoom={zoom}
        />
      )}
      {/* TASK-214 — PdfLinked underlay (below ink layers) & overlay (above ink layers) */}
      {hasPdfLayers && (
        <PdfLinkedOverlay
          docId={activeDocumentId}
          layers={layers}
          dimensions={dimensions}
          pan={livePan}
          zoom={liveZoom}
          rotation={liveRotation}
          flipX={liveFlipX}
          flipY={liveFlipY}
          isLayerEffectivelyVisible={props.isLayerEffectivelyVisible}
          getEffectiveOpacity={props.getEffectiveOpacity}
          placement="underlay"
          viewportRef={viewportRef}
          onPageSizeResolved={handlePdfPageSizeResolved}
        />
      )}
      {hasPdfLayers && (
        <PdfLinkedOverlay
          docId={activeDocumentId}
          layers={layers}
          dimensions={dimensions}
          pan={livePan}
          zoom={liveZoom}
          rotation={liveRotation}
          flipX={liveFlipX}
          flipY={liveFlipY}
          isLayerEffectivelyVisible={props.isLayerEffectivelyVisible}
          getEffectiveOpacity={props.getEffectiveOpacity}
          placement="overlay"
          viewportRef={viewportRef}
          onPageSizeResolved={handlePdfPageSizeResolved}
        />
      )}

      {/* Full-Viewport Transparent Interaction Surface (CSP-style: allows starting & dragging strokes,
          manga bleed frames, selections, shapes, and gradients freely across & outside canvas edges) */}
      <div
        ref={props.interactionRef}
        data-testid="canvas-interaction-surface"
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={handleCanvasPointerUp}
        onPointerCancel={handleCanvasPointerCancel}
        onLostPointerCapture={handleCanvasLostPointerCapture}
        onPointerEnter={props.onPointerEnter}
        onPointerLeave={(e) => {
          handleCanvasPointerLeave(e);
          props.onPointerLeave?.();
        }}
        onContextMenu={handleContextMenu}
        className="absolute inset-0 block touch-none z-15"
        style={{
          ...canvasCursorStyle,
        }}
      />

      {/* Full-Viewport Outside-Frame Crop Marquee Capture (active only during Resize Canvas in Bounds mode) */}
      <CanvasResizeMarqueeBackdrop
        dimensions={dimensions}
        viewportRef={viewportRef}
        navigation={navigation}
        pan={livePan}
        zoom={liveZoom}
        rotation={liveRotation}
        flipX={liveFlipX}
        flipY={liveFlipY}
        isSpaceDown={isSpaceDown}
        isNavigationActive={isNavigationActive}
      />

      <CameraFrameBackdrop {...frameBackdropProps} />
      <LayerMotionBackdrop {...frameBackdropProps} layers={layers} />
      <ToneMoveBackdrop {...frameBackdropProps} layers={layers} activeLayerId={activeLayerId ?? null} />

      {/* Artboard Container with 2D Affine Transformation (Pan, Zoom, Rotation, and Non-Destructive View Flip) */}
      <CanvasArtboardOverlays
        canvasProps={props}
        artboardRef={artboardRef}
        livePan={livePan}
        liveZoom={liveZoom}
        liveRotation={liveRotation}
        liveFlipX={liveFlipX}
        liveFlipY={liveFlipY}
        docId={activeDocumentId}
        pdfPageSizes={pdfPageSizes}
      />

      {/* Live vector stroke preview (DPR Canvas2D overlay, rAF-driven) */}
      <VectorLivePreview
        dimensions={dimensions}
        zoom={liveZoom}
        pan={livePan}
        rotation={liveRotation}
        flipX={liveFlipX}
        flipY={liveFlipY}
      />

      {/* SVG 1-bit Discrete Binary Threshold Filter for Manga WYSIWYG */}
      <svg className="absolute w-0 h-0 pointer-events-none overflow-hidden" aria-hidden="true">
        <defs>
          <filter id="ink-monochrome-threshold" colorInterpolationFilters="sRGB">
            <feComponentTransfer>
              <feFuncA type="discrete" tableValues="0 1" />
            </feComponentTransfer>
          </filter>
        </defs>
      </svg>

      {/* Native DX12 initialization / failure recovery banner (Tauri desktop only, zero <canvas>) */}
      <NativeEngineRecoveryBanner
        nativeActive={nativeActive}
        hasOpenDocument={hasOpenDocument}
      />
      <GpuCrashFallbackNotice />

      {/* Viewport-Space Overlays & HUD */}
      <CanvasViewportHud
        canvasProps={props}
        cursorRingRef={cursorRingRef}
        pointerStatRef={pointerStatRef}
        livePan={livePan}
        liveZoom={liveZoom}
        liveRotation={liveRotation}
        liveFlipX={liveFlipX}
        liveFlipY={liveFlipY}
        cursorWidth={cursorWidth}
        cursorHeight={cursorHeight}
        totalAngleDeg={totalAngleDeg}
        isCustomTip={isCustomTip}
        isSquare={isSquare}
        isCursorRotating={isCursorRotating}
        cursorOrientationOffsetDeg={cursorOrientationOffsetDeg}
        thicknessRatio={thicknessRatio}
        tipOutline={tipOutline}
        isResizingBrush={isResizingBrush}
        liveResizePreview={liveResizePreview}
        resizePreviewX={resizePreviewX}
        resizePreviewY={resizePreviewY}
        quickPalettePos={quickPalettePos}
        setQuickPalettePos={setQuickPalettePos}
        nativeCanvasActive={nativeActive}
        onClearNativeCanvas={onClearNativeCanvas}
      />

      {/* Focus Cross — focus page highlight (display-only; hidden outside
          `cross` arrangements / single-page mode via the hook's provider) */}
      <NotebookFocusOverlay />
    </main>
  );
});

CanvasArea.displayName = 'CanvasArea';
