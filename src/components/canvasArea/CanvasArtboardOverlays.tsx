import React from 'react';
import { buildShapeSvgPaths, isOpenShape, resolveShapeFillColor } from '../../utils/shapeEngine';
import { SelectionOverlay } from '../SelectionOverlay';
import { GradientOverlay } from '../GradientOverlay';
import { PenPathOverlay } from '../PenPathOverlay';
import { FrameEditOverlay } from '../FrameEditOverlay';
import { QuickShapeOverlay } from '../QuickShapeOverlay';
import { CanvasResizeOverlay } from '../CanvasResizeOverlay';
import { CameraFrameOverlay } from '../CameraFrameOverlay';
import { LayerMotionOverlay } from '../LayerMotionOverlay';
import { FillAreaOverlay } from './FillAreaOverlay';
import { RemotePeerCursorsOverlay } from './RemotePeerCursorsOverlay';
import { PdfTextLayerOverlay, isPdfTextLayerPointerEnabled } from '../PdfTextLayerOverlay';
import { hasPdfLinkedLayers } from '../../types/editor';
import { CanvasAreaProps, formatArtboardTransform } from './types';

const LazyTransformOverlay = React.lazy(() =>
  import('../TransformOverlay').then((m) => ({ default: m.TransformOverlay }))
);
const LazyTextEditorOverlay = React.lazy(() =>
  import('../TextEditorOverlay').then((m) => ({ default: m.TextEditorOverlay }))
);
const LazyLocal3DContainer = React.lazy(() =>
  import('../Local3DContainer').then((m) => ({ default: m.Local3DContainer }))
);

export interface CanvasArtboardOverlaysProps {
  canvasProps: CanvasAreaProps;
  artboardRef: React.RefObject<HTMLDivElement | null>;
  livePan: { x: number; y: number };
  liveZoom: number;
  liveRotation: number;
  liveFlipX: boolean;
  liveFlipY: boolean;
  docId?: string | null;
  pdfPageSizes?: Readonly<Record<string, { widthPt: number; heightPt: number }>>;
}

export const CanvasArtboardOverlays: React.FC<CanvasArtboardOverlaysProps> = ({
  canvasProps,
  artboardRef,
  livePan,
  liveZoom,
  liveRotation,
  liveFlipX,
  liveFlipY,
  docId = null,
  pdfPageSizes,
}) => {
  const {
    dimensions,
    peers = [],
    peerCursorStore,
    activePings = [],
    selection = null,
    onDeselect,
    onTransformSelection,
    onFillScreentone,
    onFillColor,
    onClearSelection,
    onDeleteOutsideSelection,
    onCutSelection,
    onCopySelection,
    onPasteSelection,
    onMoveSelectionToNewLayer,
    onInvertSelection,
    onExpandSelection,
    onContractSelection,
    onFeatherSelection,
    transformSession = null,
    onUpdateTransformSession,
    onApplyTransform,
    onCancelTransform,
    textSession = null,
    onUpdateTextSettings,
    onMoveTextSession,
    onConfirmText,
    onCancelText,
    onDeleteText,
    textDragPreview = null,
    frameDragPreview = null,
    frameEditOverlay = null,
    shapeDragPreview = null,
    quickShapePreview = null,
    lassoFillPreview = null,
    fillAreaPreview = null,
    gradientDragPreview = null,
    gradientMesh = null,
    gradientMeshMarqueeRect = null,
    isRotatingGradientMesh = false,
    gradientSettings,
    onApplyGradientMesh,
    onCancelGradientMesh,
    onStartRotateGradientMesh,
    retouchSettings,
    cloneSourceIndicator = null,
    penSession = null,
    penSettings,
    onCommitPenPath,
    onCancelPenPath,
    onToggleClosePenPath,
    tool = 'brush',
    primaryColor = '#000000',
    secondaryColor = '#ffffff',
    is3DLayerOpen = false,
    initial3DFile = null,
    onClose3DLayer,
    onInsertRasterLayer,
    onBake3DSuccess,
    perspectiveRuler = null,
    onUpdatePerspectiveRuler,
  } = canvasProps;

  return (
    <div
      ref={artboardRef}
      className="absolute top-0 left-0 origin-top-left select-none pointer-events-none z-20"
      style={{
        width: dimensions.width,
        height: dimensions.height,
        transform: formatArtboardTransform(
          livePan,
          liveZoom,
          liveRotation,
          liveFlipX,
          liveFlipY,
          dimensions
        ),
        transformOrigin: '0 0',
        backgroundColor: 'transparent',
        backgroundImage: 'none',
      }}
    >
      {/* TASK-214 — Transparent Selectable PDF Text Layer (lazy, pointer-events gated by tool) */}
      {hasPdfLinkedLayers(canvasProps.layers) && (
        <PdfTextLayerOverlay
          docId={docId}
          layers={canvasProps.layers}
          dimensions={dimensions}
          textSelectEnabled={isPdfTextLayerPointerEnabled(
            Boolean(canvasProps.pdfTextSelectMode),
            tool
          )}
          isLayerEffectivelyVisible={canvasProps.isLayerEffectivelyVisible}
          pageSizes={pdfPageSizes}
        />
      )}

      {/* Zero-Rerender Remote Peer Ghost Cursors (GPU-composited translate3d + rAF smoothing) */}
      <RemotePeerCursorsOverlay
        peers={peers}
        peerCursorStore={peerCursorStore}
        navigation={canvasProps.navigation}
        liveFlipX={liveFlipX}
        liveFlipY={liveFlipY}
        liveZoom={liveZoom}
        liveRotation={liveRotation}
      />

      {/* Canvas Radar Pings */}
      {activePings.map((ping) => (
        <div
          key={ping.id}
          className="absolute pointer-events-none z-30 -translate-x-1/2 -translate-y-1/2"
          style={{ left: `${ping.x}px`, top: `${ping.y}px` }}
        >
          <div
            className="w-12 h-12 rounded-full border-2 animate-ping"
            style={{ borderColor: ping.color }}
          />
          <div
            className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full shadow-md"
            style={{ backgroundColor: ping.color }}
          />
          <div
            className="absolute top-5 left-1/2 -translate-x-1/2 px-1.5 py-0.5 rounded text-[10px] font-bold text-white whitespace-nowrap shadow-md"
            style={{
              backgroundColor: ping.color,
              transform: `scale(${liveFlipX ? -1 : 1}, ${liveFlipY ? -1 : 1})`,
            }}
          >
            {ping.name}
          </div>
        </div>
      ))}

      {/* Selection Overlay */}
      {selection && (
        <SelectionOverlay
          selection={selection}
          dimensions={dimensions}
          zoom={liveZoom}
          flipX={liveFlipX}
          flipY={liveFlipY}
          hideActionBar={Boolean(transformSession?.active)}
          onDeselect={onDeselect || (() => {})}
          onTransformSelection={onTransformSelection || (() => {})}
          onFillScreentone={onFillScreentone || (() => {})}
          onFillColor={onFillColor || (() => {})}
          onClearSelection={onClearSelection || (() => {})}
          onDeleteOutsideSelection={onDeleteOutsideSelection}
          onCutSelection={onCutSelection}
          onCopySelection={onCopySelection}
          onPasteSelection={onPasteSelection}
          onMoveSelectionToNewLayer={onMoveSelectionToNewLayer}
          onInvertSelection={onInvertSelection || (() => {})}
          onExpandSelection={onExpandSelection}
          onContractSelection={onContractSelection}
          onFeatherSelection={onFeatherSelection}
        />
      )}

      {/* Free Transform / Perspective / Mesh / Puppet / Cage Overlay */}
      {transformSession?.active && (
        <React.Suspense fallback={null}>
          <LazyTransformOverlay
            session={transformSession}
            dimensions={dimensions}
            zoom={liveZoom}
            rotation={liveRotation}
            flipX={liveFlipX}
            flipY={liveFlipY}
            isSpaceDown={canvasProps.isSpaceDown}
            isNavigationActive={Boolean(
              canvasProps.isSpaceDown ||
                canvasProps.isPanning ||
                canvasProps.isRotating ||
                canvasProps.isZoomDragging ||
                canvasProps.isRotateModifier ||
                canvasProps.heldModifierAction === 'pan' ||
                canvasProps.heldModifierAction === 'rotate' ||
                canvasProps.heldModifierAction === 'zoom-drag'
            )}
            onUpdateSession={onUpdateTransformSession || (() => {})}
            onApply={onApplyTransform || (() => {})}
            onCancel={onCancelTransform || (() => {})}
          />
        </React.Suspense>
      )}

      {/* Direct WYSIWYG Text Editor Overlay */}
      {textSession && (
        <React.Suspense fallback={null}>
          <LazyTextEditorOverlay
            x={textSession.x}
            y={textSession.y}
            settings={textSession.settings}
            editingLayerId={textSession.editingLayerId}
            primaryColor={canvasProps.primaryColor}
            zoom={liveZoom}
            rotation={liveRotation}
            flipX={liveFlipX}
            flipY={liveFlipY}
            onUpdateSettings={onUpdateTextSettings || (() => {})}
            onMove={onMoveTextSession || (() => {})}
            onConfirm={onConfirmText || (() => {})}
            onCancel={onCancelText || (() => {})}
            onDelete={onDeleteText}
          />
        </React.Suspense>
      )}

      {/* Click-Drag Wrapped Text Box Preview */}
      {textDragPreview && (
        <svg
          data-testid="text-drag-preview-svg"
          className="absolute inset-0 w-full h-full overflow-visible pointer-events-none z-35"
          viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
        >
          <rect
            x={Math.min(textDragPreview.start.x, textDragPreview.end.x)}
            y={Math.min(textDragPreview.start.y, textDragPreview.end.y)}
            width={Math.abs(textDragPreview.end.x - textDragPreview.start.x)}
            height={Math.abs(textDragPreview.end.y - textDragPreview.start.y)}
            fill="rgba(56, 189, 248, 0.08)"
            stroke="#38bdf8"
            strokeWidth={1.5 / liveZoom}
            strokeDasharray={`${5 / liveZoom},${3 / liveZoom}`}
          />
        </svg>
      )}

      {/* Frame Border Folder Create / Divide Live Preview */}
      {frameDragPreview && (
        <svg
          data-testid="frame-drag-preview-svg"
          className="absolute inset-0 w-full h-full overflow-visible pointer-events-none z-35"
          viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
        >
          {frameDragPreview.mode === 'create' ? (
            <rect
              x={Math.min(frameDragPreview.start.x, frameDragPreview.end.x)}
              y={Math.min(frameDragPreview.start.y, frameDragPreview.end.y)}
              width={Math.abs(frameDragPreview.end.x - frameDragPreview.start.x)}
              height={Math.abs(frameDragPreview.end.y - frameDragPreview.start.y)}
              fill="rgba(0, 188, 212, 0.08)"
              stroke="#00bcd4"
              strokeWidth={2 / liveZoom}
              strokeDasharray={`${6 / liveZoom},${4 / liveZoom}`}
            />
          ) : (
            <>
              <line
                x1={frameDragPreview.start.x}
                y1={frameDragPreview.start.y}
                x2={frameDragPreview.end.x}
                y2={frameDragPreview.end.y}
                stroke="#00e5ff"
                strokeWidth={2.5 / liveZoom}
                strokeDasharray={`${8 / liveZoom},${4 / liveZoom}`}
              />
              <circle
                cx={frameDragPreview.start.x}
                cy={frameDragPreview.start.y}
                r={4 / liveZoom}
                fill="#00e5ff"
              />
              <circle
                cx={frameDragPreview.end.x}
                cy={frameDragPreview.end.y}
                r={4 / liveZoom}
                fill="#00e5ff"
              />
            </>
          )}
        </svg>
      )}

      {frameEditOverlay && (
        <FrameEditOverlay
          overlay={frameEditOverlay}
          width={dimensions.width}
          height={dimensions.height}
          zoom={liveZoom}
        />
      )}

      {/* Live Geometric Shape Placement Preview */}
      {shapeDragPreview && (() => {
        const { geom, mainPath, arrowHeadPath } = buildShapeSvgPaths(shapeDragPreview);
        const s = shapeDragPreview.settings;
        const open = isOpenShape(s.shape);
        const strokeColor = primaryColor || '#000000';
        const fillColor = resolveShapeFillColor(s, strokeColor, secondaryColor);
        const shouldFill = !open && (s.mode === 'fill' || s.mode === 'both');
        const shouldStroke = open || s.mode === 'stroke' || s.mode === 'both';
        const dashArray = s.dashed ? `${Math.max(1, s.dashLength)} ${Math.max(1, s.dashGap)}` : undefined;
        const invZoom = 1 / Math.max(0.05, liveZoom);
        const readoutText = open
          ? `${Math.round(geom.length)}px · ${Math.round(geom.angleDeg)}°`
          : `${Math.round(geom.width)} × ${Math.round(geom.height)}px`;
        return (
          <>
            <svg
              className="absolute inset-0 w-full h-full pointer-events-none z-30 overflow-visible"
              viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
            >
              {mainPath && (
                <path
                  d={mainPath}
                  fill={shouldFill ? fillColor : 'none'}
                  stroke={shouldStroke ? strokeColor : 'none'}
                  strokeWidth={Math.max(1, s.strokeWidth)}
                  strokeLinecap={s.lineCap}
                  strokeLinejoin={s.lineJoin}
                  strokeDasharray={dashArray}
                  opacity={Math.max(0.05, Math.min(1, s.opacity))}
                />
              )}
              {arrowHeadPath && (
                <path
                  d={arrowHeadPath}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth={Math.max(1, s.strokeWidth)}
                  strokeLinecap={s.lineCap}
                  strokeLinejoin={s.lineJoin}
                  opacity={Math.max(0.05, Math.min(1, s.opacity))}
                />
              )}
              {!open && geom.width > 1 && geom.height > 1 && (
                <rect
                  x={geom.x}
                  y={geom.y}
                  width={geom.width}
                  height={geom.height}
                  fill="none"
                  stroke="var(--ui-accent)"
                  strokeOpacity={0.65}
                  strokeWidth={1 * invZoom}
                  strokeDasharray={`${4 * invZoom} ${3 * invZoom}`}
                />
              )}
            </svg>
            <div
              className="absolute pointer-events-none z-30 px-1.5 py-0.5 rounded-ui-xs bg-ui-floating border border-ui-default text-ui-primary shadow-ui-floating font-ui-mono tabular-nums text-[10px] whitespace-nowrap"
              style={{
                left: `${geom.x2}px`,
                top: `${geom.y2}px`,
                transform: `translate(${10 * invZoom}px, ${10 * invZoom}px) scale(${invZoom})`,
                transformOrigin: 'top left',
              }}
            >
              {readoutText}
            </div>
          </>
        );
      })()}

      {/* QuickShape Interactive Hold-to-Snap Guide & Handles Overlay */}
      {quickShapePreview && (
        <QuickShapeOverlay
          dimensions={dimensions}
          zoom={liveZoom}
          rotation={liveRotation}
          flipX={liveFlipX}
          flipY={liveFlipY}
          preview={quickShapePreview}
        />
      )}

      {/* The areas the Easy Fill Brush is going to fill */}
      {fillAreaPreview && <FillAreaOverlay area={fillAreaPreview} />}

      {/* Real-Time Lasso Fill / Enclose & Fill / Paint Unfilled Area Visual Preview */}
      {lassoFillPreview && lassoFillPreview.points.length > 0 && (() => {
        const pts = lassoFillPreview.points;
        const previewMode = lassoFillPreview.mode ?? 'lasso';
        const invZoom = 1 / Math.max(0.05, liveZoom);
        const openPathD =
          `M ${pts[0].x} ${pts[0].y}` +
          pts
            .slice(1)
            .map((p) => ` L ${p.x} ${p.y}`)
            .join('');
        const closedPathD = pts.length >= 3 ? `${openPathD} Z` : '';
        const previewOpacity = Math.max(0, Math.min(1, lassoFillPreview.opacity));
        const hasSelClip = Boolean(
          selection &&
            (selection.svgPath ||
              selection.type === 'rect' ||
              (selection.type === 'lasso' && selection.polygon && selection.polygon.length >= 3))
        );
        const lastPt = pts[pts.length - 1];
        const firstPt = pts[0];
        const patSize = Math.max(4, 8 * invZoom);
        const halfPat = patSize / 2;

        if (previewMode === 'paint-unfilled' || previewMode === 'easy-fill') {
          // Easy Fill shows the filled areas themselves, so its trail stays faint
          const isEasyFill = previewMode === 'easy-fill';
          const trailColor = !isEasyFill
            ? '#22c55e'
            : lassoFillPreview.isTransparentInk
              ? '#f87171'
              : lassoFillPreview.color;
          const trailCore = isEasyFill ? '#ffffff' : '#86efac';
          const strokeWidth = Math.max(2, lassoFillPreview.brushSize ?? 24);
          return (
            <svg
              className="absolute inset-0 w-full h-full pointer-events-none z-30 overflow-visible"
              viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
            >
              <defs>
                {hasSelClip && selection && (
                  <clipPath id="lasso-fill-preview-sel-clip">
                    {selection.svgPath ? (
                      <path d={selection.svgPath} clipRule="evenodd" />
                    ) : selection.type === 'rect' ? (
                      <rect
                        x={selection.bounds.x}
                        y={selection.bounds.y}
                        width={selection.bounds.width}
                        height={selection.bounds.height}
                      />
                    ) : selection.type === 'lasso' && selection.polygon ? (
                      <polygon points={selection.polygon.map((p) => `${p.x},${p.y}`).join(' ')} />
                    ) : null}
                  </clipPath>
                )}
              </defs>
              {/* Uniform translucent mask stroke (green for Paint Unfilled Area, like CSP) */}
              <g
                opacity={isEasyFill ? 0.22 : 0.38}
                clipPath={hasSelClip ? 'url(#lasso-fill-preview-sel-clip)' : undefined}
              >
                {pts.length === 1 ? (
                  <circle cx={pts[0].x} cy={pts[0].y} r={strokeWidth / 2} fill={trailColor} />
                ) : (
                  <path
                    d={openPathD}
                    fill="none"
                    stroke={trailColor}
                    strokeWidth={strokeWidth}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                )}
              </g>
              {isEasyFill && pts.length >= 2 && (
                <path
                  d={openPathD}
                  fill="none"
                  stroke="#000000"
                  strokeOpacity={0.55}
                  strokeWidth={1.6 * invZoom}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
              {pts.length >= 2 && (
                <path
                  d={openPathD}
                  fill="none"
                  stroke={trailCore}
                  strokeOpacity={0.75}
                  strokeWidth={1.1 * invZoom}
                  strokeDasharray={`${3 * invZoom} ${3 * invZoom}`}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
            </svg>
          );
        }

        const isEncloseMode = previewMode === 'enclose-and-fill';
        const contourStroke = lassoFillPreview.isTransparentInk
          ? '#f87171'
          : isEncloseMode
            ? '#38bdf8'
            : '#ffffff';
        const effectiveFillOpacity = isEncloseMode
          ? lassoFillPreview.isTransparentInk
            ? 0.42
            : Math.min(0.28, Math.max(0.12, previewOpacity * 0.28))
          : previewOpacity;

        return (
          <svg
            className="absolute inset-0 w-full h-full pointer-events-none z-30 overflow-visible"
            viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
          >
            <defs>
              {hasSelClip && selection && (
                <clipPath id="lasso-fill-preview-sel-clip">
                  {selection.svgPath ? (
                    <path d={selection.svgPath} clipRule="evenodd" />
                  ) : selection.type === 'rect' ? (
                    <rect
                      x={selection.bounds.x}
                      y={selection.bounds.y}
                      width={selection.bounds.width}
                      height={selection.bounds.height}
                    />
                  ) : selection.type === 'lasso' && selection.polygon ? (
                    <polygon points={selection.polygon.map((p) => `${p.x},${p.y}`).join(' ')} />
                  ) : null}
                </clipPath>
              )}
              {lassoFillPreview.isTransparentInk && (
                <pattern
                  id="lasso-fill-erase-pattern"
                  width={patSize}
                  height={patSize}
                  patternUnits="userSpaceOnUse"
                >
                  <rect width={patSize} height={patSize} fill="rgba(255,255,255,0.45)" />
                  <rect width={halfPat} height={halfPat} fill="rgba(180,180,180,0.45)" />
                  <rect
                    x={halfPat}
                    y={halfPat}
                    width={halfPat}
                    height={halfPat}
                    fill="rgba(180,180,180,0.45)"
                  />
                </pattern>
              )}
            </defs>

            {closedPathD && (
              <path
                d={closedPathD}
                fill={
                  lassoFillPreview.isTransparentInk
                    ? 'url(#lasso-fill-erase-pattern)'
                    : lassoFillPreview.color
                }
                fillOpacity={effectiveFillOpacity}
                clipPath={hasSelClip ? 'url(#lasso-fill-preview-sel-clip)' : undefined}
              />
            )}

            {/* Drawn freehand contour */}
            <path
              d={openPathD}
              fill="none"
              stroke="#000000"
              strokeOpacity={0.75}
              strokeWidth={2.5 * invZoom}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d={openPathD}
              fill="none"
              stroke={contourStroke}
              strokeWidth={1.3 * invZoom}
              strokeDasharray={isEncloseMode ? `${5 * invZoom} ${3 * invZoom}` : undefined}
              strokeLinecap="round"
              strokeLinejoin="round"
            />

            {/* Dashed closing segment from current cursor back to start */}
            {pts.length >= 2 && (
              <line
                x1={lastPt.x}
                y1={lastPt.y}
                x2={firstPt.x}
                y2={firstPt.y}
                stroke={contourStroke}
                strokeOpacity={0.85}
                strokeWidth={1.25 * invZoom}
                strokeDasharray={`${4 * invZoom} ${3 * invZoom}`}
              />
            )}
          </svg>
        );
      })()}

      {/* Live Gradient Guide & Interactive Mesh Gradient Overlay */}
      {(gradientDragPreview || gradientMesh) && (
        <GradientOverlay
          dimensions={dimensions}
          zoom={liveZoom}
          flipX={liveFlipX}
          flipY={liveFlipY}
          dragPreview={gradientDragPreview}
          mesh={gradientMesh}
          marqueeRect={gradientMeshMarqueeRect}
          isRotatingMesh={isRotatingGradientMesh}
          opacity={gradientSettings?.opacity ?? 1}
          onApplyMesh={onApplyGradientMesh}
          onCancelMesh={onCancelGradientMesh}
          onStartRotateMesh={onStartRotateGradientMesh}
        />
      )}

      {/* Clone Stamp Source Anchor & Live Sample Crosshair */}
      {tool === 'retouch' &&
        retouchSettings?.mode === 'clone-stamp' &&
        cloneSourceIndicator &&
        cloneSourceIndicator.anchor.x > -9000 && (() => {
          const invZoom = 1 / Math.max(0.05, liveZoom);
          const pt = cloneSourceIndicator.liveSamplePos || cloneSourceIndicator.anchor;
          const r = Math.max(6 * invZoom, (retouchSettings.size * 0.5));
          return (
            <svg
              className="absolute inset-0 w-full h-full pointer-events-none z-35 overflow-visible"
              viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
            >
              <circle
                cx={pt.x}
                cy={pt.y}
                r={r}
                fill="none"
                stroke="#ffffff"
                strokeOpacity={0.75}
                strokeWidth={1.2 * invZoom}
                strokeDasharray={`${4 * invZoom} ${3 * invZoom}`}
              />
              <line
                x1={pt.x - 8 * invZoom}
                y1={pt.y}
                x2={pt.x + 8 * invZoom}
                y2={pt.y}
                stroke="#38bdf8"
                strokeWidth={1.6 * invZoom}
              />
              <line
                x1={pt.x}
                y1={pt.y - 8 * invZoom}
                x2={pt.x}
                y2={pt.y + 8 * invZoom}
                stroke="#38bdf8"
                strokeWidth={1.6 * invZoom}
              />
            </svg>
          );
        })()}

      {/* True Cubic Bézier Pen Tool Interactive Overlay */}
      {penSession && penSettings && (
        <PenPathOverlay
          dimensions={dimensions}
          zoom={liveZoom}
          flipX={liveFlipX}
          flipY={liveFlipY}
          session={penSession}
          settings={penSettings}
          primaryColor={primaryColor}
          secondaryColor={secondaryColor}
          onCommit={onCommitPenPath}
          onCancel={onCancelPenPath}
          onToggleClose={onToggleClosePenPath}
        />
      )}

      {/* Local-Only 3D Viewport Reference Stage (Interactive with 3D Tool, Pass-Through with 2D Tools) */}
      {is3DLayerOpen && onClose3DLayer && onInsertRasterLayer && (
        <React.Suspense fallback={null}>
          <LazyLocal3DContainer
            dimensions={dimensions}
            viewportRef={canvasProps.viewportRef}
            navigation={canvasProps.navigation}
            zoom={liveZoom}
            pan={livePan}
            rotation={liveRotation}
            flipX={liveFlipX}
            flipY={liveFlipY}
            activeTool={tool}
            isSpaceDown={canvasProps.isSpaceDown}
            isOpen={is3DLayerOpen}
            initialFile={initial3DFile}
            onClose={onClose3DLayer}
            onInsertRasterLayer={onInsertRasterLayer}
            onBakeSuccess={onBake3DSuccess}
            perspectiveRuler={perspectiveRuler}
            onUpdatePerspectiveRuler={onUpdatePerspectiveRuler}
          />
        </React.Suspense>
      )}

      <CameraFrameOverlay
        timeline={canvasProps.animationTimeline}
        dimensions={dimensions}
        zoom={liveZoom}
      />

      <LayerMotionOverlay
        timeline={canvasProps.animationTimeline}
        layers={canvasProps.layers}
        dimensions={dimensions}
        zoom={liveZoom}
      />

      {/* Interactive Resize Canvas / Manual Crop Overlay */}
      <CanvasResizeOverlay
        dimensions={dimensions}
        viewportRef={canvasProps.viewportRef}
        navigation={canvasProps.navigation}
        pan={livePan}
        zoom={liveZoom}
        rotation={liveRotation}
        flipX={liveFlipX}
        flipY={liveFlipY}
        isNavigationActive={
          canvasProps.isSpaceDown ||
          canvasProps.isPanning ||
          canvasProps.isRotating ||
          Boolean(canvasProps.isZoomDragging) ||
          canvasProps.isRotateModifier ||
          canvasProps.heldModifierAction === 'pan' ||
          canvasProps.heldModifierAction === 'rotate' ||
          canvasProps.heldModifierAction === 'zoom-drag'
        }
        onApply={canvasProps.onApplyResizeCanvas}
      />
    </div>
  );
};
