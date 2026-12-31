import {
  BrushSettings,
  CanvasDimensions,
  LayerItem,
  Point,
  VectorKnot,
  VectorStroke,
} from '../../types/editor';
import { documentStore } from '../../utils/documentStore';
import {
  isTauriDesktopRuntime,
  nativeRasterizeVectorLayer,
  type NativeVectorStrokePath,
} from '../../utils/nativeEngineBridge';
import {
  applyTaperToKnots,
  stabilizeVectorPoints,
} from '../../utils/vectorStrokeGeometry';
import { multiplayerService } from '../../services/multiplayerService';
import {
  applyVectorEraser,
  computeStrokeBounds,
  simplifyPathPoints,
} from '../../utils/vectorEngine';
import { t, td } from '../../i18n';
import { PushHistoryStepFn } from './types';

export function toNativeVectorStrokes(strokes: VectorStroke[]): NativeVectorStrokePath[] {
  return strokes
    .filter((s) => s.visible !== false && s.knots.length > 0)
    .map((s) => ({
      id: s.name ?? String(s.vecNum),
      points: s.knots.map((k) => ({
        x: k.x,
        y: k.y,
        pressure: k.pressure ?? 1.0,
        width: k.width ?? 1.0,
      })),
      color: s.color === 'none' ? '#000000' : s.color,
      size: s.baseWidth || 4,
      opacity: s.opacity ?? 1.0,
      hardness: 0.92,
      closed: Boolean(s.closed),
    }));
}

export interface CommitVectorStrokeArgs {
  activeLayer: LayerItem;
  currentLayerId: string;
  allPoints: Point[];
  bs: BrushSettings;
  isEraser: boolean;
  isPencil: boolean;
  isMonochrome: boolean;
  strokeColor: string;
  dims: CanvasDimensions;
  mergedDirty: { minX: number; minY: number; maxX: number; maxY: number } | null;
  strokeId: string | null;
  labelOverride?: string;
  pushHistoryStep: PushHistoryStepFn;
  zoom?: number;
}

export function commitVectorStrokeOrErase({
  activeLayer,
  currentLayerId,
  allPoints,
  bs,
  isEraser,
  isPencil,
  strokeColor,
  dims,
  mergedDirty,
  strokeId,
  labelOverride,
  pushHistoryStep,
  zoom = 1.0,
}: CommitVectorStrokeArgs): VectorStroke | undefined {
  // Brush smoothing/stabilization (panel values) shape the centerline BEFORE
  // knots are committed — the same smoothed path is what the web bake AND the
  // Hybrid PDF export render, so screen and file agree (parity goal 2).
  const smoothedPoints = stabilizeVectorPoints(
    allPoints,
    bs.smoothing,
    bs.stabilization
  );
  // Pressure chain (parity with the raster getCanvasPoint formula):
  // usePressure/pressureCurveGamma/pressureInputMin/Max are applied upstream
  // (getCanvasPoint → evaluatePenPressureCurve) and ride along on each Point's
  // pressure/width; the fallback below mirrors that formula exactly so a
  // point missing width still resolves the pressure-modulated size.
  const minF = bs.minSizeFactor ?? 0.1;
  const knots: VectorKnot[] = smoothedPoints.map((pt, idx) => {
    const fallbackWidth =
      bs.usePressure !== false
        ? Math.max(0.5, (bs.size || 10) * (minF + (1 - minF) * (pt.pressure ?? 1)))
        : Math.max(0.5, bs.size || 10);
    return {
      x: pt.x,
      y: pt.y,
      pressure: pt.pressure,
      width: pt.width || fallbackWidth,
      timestamp: Date.now() + idx,
    };
  });
  const prevStrokes = [...(activeLayer.vectorStrokes || [])];
  const docId = documentStore.getActiveDocumentId();

  // Screen-space brush size: calculate effective canvas width based on zoom
  const baseBrushSize = bs.size || 10;
  const effectiveCanvasPx = bs.brushSizeSpecifiedByScreen
    ? Math.max(0.05, Math.min(2000.0, baseBrushSize / Math.max(0.05, zoom)))
    : baseBrushSize;

  if (isEraser) {
    const eraserRadius = Math.max(1, effectiveCanvasPx * 0.5);
    const eraserPath = allPoints.map((p) => ({ x: p.x, y: p.y }));
    const eraserResult = applyVectorEraser(eraserPath, eraserRadius, prevStrokes, 'intersection');
    const updatedStrokes = eraserResult.updatedStrokes;
    activeLayer.vectorStrokes = updatedStrokes;

    // The stroke-list change reaches Rust through this call on desktop;
    // web GPU pass renders instead.
    if (isTauriDesktopRuntime()) {
      void nativeRasterizeVectorLayer(
        currentLayerId,
        toNativeVectorStrokes(updatedStrokes),
        true,
        docId,
        { before: prevStrokes, after: updatedStrokes }
      ).catch(() => {});
    }

    pushHistoryStep(
      'eraser',
      t('Vector Eraser'),
      null,
      null,
      currentLayerId,
      mergedDirty
        ? {
            x: Math.max(0, Math.floor(mergedDirty.minX)),
            y: Math.max(0, Math.floor(mergedDirty.minY)),
            width: Math.max(1, Math.ceil(mergedDirty.maxX - mergedDirty.minX)),
            height: Math.max(1, Math.ceil(mergedDirty.maxY - mergedDirty.minY)),
          }
        : { x: 0, y: 0, width: dims.width, height: dims.height },
      undefined,
      { before: prevStrokes, after: updatedStrokes },
      undefined,
      strokeId || undefined
    );
    if (multiplayerService.isConnected()) {
      multiplayerService.sendLayerUpdate(currentLayerId, { vectorStrokes: updatedStrokes });
    }
    return undefined;
  }

  const simplifiedKnots = simplifyPathPoints(knots, 0.5);
  const strokeKnots = simplifiedKnots.length >= 2 ? simplifiedKnots : knots;
  // Taper (head/tail width modulation) scales the committed widths — stamped
  // into the knots so the screen bake AND the PDF export resolve identical
  // widths (parity goal 2).
  const taperedKnots = applyTaperToKnots(strokeKnots, bs.taper);
  const bounds = computeStrokeBounds(taperedKnots);
  const newStroke: VectorStroke = {
    vecNum: 0,
    layerId: currentLayerId,
    name: strokeId ?? undefined,
    visible: true,
    locked: false,
    tool: isPencil ? 'pencil' : 'brush',
    curveType: 'catmull-rom',
    closed: false,
    knots: taperedKnots,
    color: strokeColor,
    baseWidth: effectiveCanvasPx,
    opacity: bs.opacity ?? 1.0,
    capStyle: bs.vectorCapStyle ?? 'round',
    joinStyle: bs.vectorJoinStyle ?? 'round',
    // JS fallback commits baked knots (`applyTaperToKnots` above), so the
    // widths are authoritative; mark explicitly so the derived-width path
    // (`bakedWidths === false`, Rust stylus strokes) never re-derives them.
    bakedWidths: true,
    transform: [1, 0, 0, 1, 0, 0],
    bounds,
    rev: 0,
  };

  const updatedStrokes = [...prevStrokes, newStroke];
  activeLayer.vectorStrokes = updatedStrokes;

  const vPad = Math.ceil(Math.max(16, bs.size || 10));
  const vx = Math.max(0, Math.floor(bounds.minX - vPad));
  const vy = Math.max(0, Math.floor(bounds.minY - vPad));
  const vw = Math.max(0, Math.min(dims.width, Math.ceil(bounds.maxX + vPad)) - vx);
  const vh = Math.max(0, Math.min(dims.height, Math.ceil(bounds.maxY + vPad)) - vy);

  // The stroke-list change reaches Rust through this call on desktop;
  // web GPU pass renders instead.
  if (isTauriDesktopRuntime()) {
    void nativeRasterizeVectorLayer(
      currentLayerId,
      toNativeVectorStrokes(updatedStrokes),
      true,
      docId,
      { before: prevStrokes, after: updatedStrokes }
    ).catch(() => {});
  }

  pushHistoryStep(
    isPencil ? 'pencil' : 'brush',
    labelOverride || (bs.brushName ? td(bs.brushName) : isPencil ? t('Vector Pencil') : t('Vector Pen')),
    null,
    null,
    currentLayerId,
    vw > 0 && vh > 0
      ? { x: vx, y: vy, width: vw, height: vh }
      : { x: 0, y: 0, width: dims.width, height: dims.height },
    undefined,
    { before: prevStrokes, after: updatedStrokes },
    undefined,
    strokeId || String(newStroke.vecNum)
  );

  return newStroke;
}