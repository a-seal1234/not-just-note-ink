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
import { bakeVectorStrokeRegionToGrid } from '../../utils/vectorLayerRenderer';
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
    .filter((s) => !s.deleted && s.knots.length > 0)
    .map((s) => ({
      id: s.id,
      points: s.knots.map((k) => ({
        x: k.x,
        y: k.y,
        pressure: k.pressure ?? 1.0,
        width: k.width,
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

  if (isEraser) {
    const eraserRadius = Math.max(1, (bs.size || 10) * 0.5);
    const eraserPath = allPoints.map((p) => ({ x: p.x, y: p.y }));
    const eraserResult = applyVectorEraser(eraserPath, eraserRadius, prevStrokes, 'intersection');
    const updatedStrokes = eraserResult.updatedStrokes;
    activeLayer.vectorStrokes = updatedStrokes;

    if (isTauriDesktopRuntime()) {
      void nativeRasterizeVectorLayer(
        currentLayerId,
        toNativeVectorStrokes(updatedStrokes),
        true,
        docId
      ).catch(() => {});
    } else {
      // Web: incremental re-bake of ONLY the affected bbox (eraser path +
      // radius pad) — never a whole-layer clear + re-bake (goal 1).
      const erasePad = Math.ceil(eraserRadius + 8);
      const base = mergedDirty ?? {
        minX: 0,
        minY: 0,
        maxX: dims.width,
        maxY: dims.height,
      };
      const bx = Math.max(0, Math.floor(base.minX));
      const by = Math.max(0, Math.floor(base.minY));
      void bakeVectorStrokeRegionToGrid({
        layerId: currentLayerId,
        strokes: updatedStrokes,
        region: {
          x: Math.max(0, bx - erasePad),
          y: Math.max(0, by - erasePad),
          width:
            Math.ceil(base.maxX) - bx + erasePad * 2,
          height:
            Math.ceil(base.maxY) - by + erasePad * 2,
        },
        dimensions: dims,
        explicitDocId: docId,
        label: 'erase vector strokes',
      }).catch(() => {});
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
    id: strokeId || `vec-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    layerId: currentLayerId,
    tool: isPencil ? 'pencil' : 'brush',
    knots: taperedKnots,
    color: strokeColor,
    baseWidth: bs.size || 10,
    opacity: bs.opacity ?? 1.0,
    bounds,
    // Cap/join stamped from the vector brush panel; omitted when unset so
    // persisted JSON stays lean and pre-existing strokes keep their defaults.
    ...(bs.vectorCapStyle ? { capStyle: bs.vectorCapStyle } : {}),
    ...(bs.vectorJoinStyle ? { joinStyle: bs.vectorJoinStyle } : {}),
  };

  const updatedStrokes = [...prevStrokes, newStroke];
  activeLayer.vectorStrokes = updatedStrokes;

  const vPad = Math.ceil(Math.max(16, bs.size || 10));
  const vx = Math.max(0, Math.floor(bounds.minX - vPad));
  const vy = Math.max(0, Math.floor(bounds.minY - vPad));
  const vw = Math.max(0, Math.min(dims.width, Math.ceil(bounds.maxX + vPad)) - vx);
  const vh = Math.max(0, Math.min(dims.height, Math.ceil(bounds.maxY + vPad)) - vy);

  if (isTauriDesktopRuntime()) {
    void nativeRasterizeVectorLayer(
      currentLayerId,
      toNativeVectorStrokes(updatedStrokes),
      true,
      docId
    ).catch(() => {});
  } else if (vw > 0 && vh > 0) {
    // Web: incremental bake of ONLY the new stroke's dirty rect — strokes
    // outside the rect are never touched (goal 1: no flicker, no lag).
    void bakeVectorStrokeRegionToGrid({
      layerId: currentLayerId,
      strokes: updatedStrokes,
      region: { x: vx, y: vy, width: vw, height: vh },
      dimensions: dims,
      explicitDocId: docId,
      label: 'draw vector stroke',
    }).catch(() => {});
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
    newStroke.id
  );

  return newStroke;
}