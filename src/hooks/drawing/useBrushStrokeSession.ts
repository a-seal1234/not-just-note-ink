import React, { useRef, useCallback, useEffect } from 'react';
import {
  ToolType,
  BrushSettings,
  Point,
  CanvasDimensions,
  CanvasSelection,
  CanvasColorMode,
  DirtyRect,
  LayerItem,
  VectorStroke,
  isPixelOnlyVectorLayer,
} from '../../types/editor';
import { PerspectiveRuler, StraightRuler, ConstraintAxis } from '../../types/perspective';
import { QuickShapePreviewState } from '../../utils/quickShapeEngine';
import { useToolStore, useUiStore, uiStoreActions } from '../../stores';
import { multiplayerService } from '../../services/multiplayerService';
import {
  resetVectorLivePreview,
  pushVectorLivePoint,
  setVectorLiveBrushSettings,
  clearVectorLivePreview,
} from '../../utils/vectorLivePreview';
import { VectorInputBatcher } from '../../utils/vectorInputBatcher';
import type { ActiveVectorToolStyle } from '../../utils/nativeEngineBridge';
import { documentStore } from '../../utils/documentStore';
import { recoveryService } from '../../services/recoveryService';
import { artworkTimeTracker } from '../../utils/artworkTimeTracker';
import { screenToCanvas } from '../../utils/canvasUtils';
import {
  evaluatePenPressureCurve,
  resolveEffectiveBrushPressureCurve,
} from '../../utils/pressureCurve';
import { enforceColorMode } from '../../utils/colorUtils';
import {
  NativeCommittedStrokePoint,
  NativeStrokeCommittedEvent,
  subscribeNativeCollabLiveStrokeCancel,
  subscribeNativeCollabLiveStrokeChunk,
  subscribeNativeCollabLiveStrokeStart,
  subscribeNativeStrokeCommitted,
} from '../../utils/nativeEngineBridge';
import { commitVectorStrokeOrErase } from './useVectorDrawing';
import { t, td } from '../../i18n';
import {
  CollabStrokeFinishOptions,
  CollabStrokeStartExtras,
  LastStrokeEndState,
  PushHistoryStepFn,
} from './types';

/** Vector-layer live strokes stream their points to peers this often (ms). */
export const VECTOR_LIVE_CHUNK_INTERVAL_MS = 30;

function nativePointToPoint(p: NativeCommittedStrokePoint): Point {
  return {
    x: p.x,
    y: p.y,
    pressure: p.pressure,
    width: p.width,
    tiltX: p.tiltX,
    tiltY: p.tiltY,
    twist: p.twist,
    timestamp: p.timestampMs,
    isCorner: p.isCorner,
  };
}

/**
 * Mirrors one committed native stroke to peers.
 * - Mask strokes send the layer mask (raster tiles never carry mask pixels).
 * - Raster strokes send EXACTLY the tiles the stroke changed (`touchedCoords`, including tiles it
 *   cleared, which go out as `TILE_CODEC_EMPTY`). The dirty-rect AABB is only a fallback for an
 *   older engine: for diagonal or symmetric strokes it would also ship untouched tiles, and its
 *   empty ones as tombstones that erase other peers' pixels.
 * - `collabCaptureId` makes Rust encode the tiles exactly as this commit left them.
 */
export function syncCommittedNativeStroke(
  ev: Pick<
    NativeStrokeCommittedEvent,
    'layerId' | 'dirtyRect' | 'isMask' | 'touchedCoords' | 'collabCaptureId'
  >,
  strokeId: string,
  docId: string | null,
  onQueued?: () => void
): void {
  const layerId = ev.layerId;
  if (ev.isMask === true) {
    multiplayerService.markStrokeTileCommit(strokeId, 0, layerId);
    multiplayerService.sendNativeLayerMask(layerId, undefined, undefined, docId);
    onQueued?.();
    return;
  }
  if (Array.isArray(ev.touchedCoords)) {
    if (ev.touchedCoords.length === 0) {
      multiplayerService.markStrokeTileCommit(strokeId, 0, layerId);
      onQueued?.();
      return;
    }
    multiplayerService.streamNativeLayerTiles(layerId, {
      coords: ev.touchedCoords,
      strokeId,
      docId,
      ...(typeof ev.collabCaptureId === 'number' ? { captureId: ev.collabCaptureId } : {}),
      onQueued,
    });
    return;
  }
  multiplayerService.streamNativeDirtyRectTiles(layerId, ev.dirtyRect, {
    strokeId,
    docId,
    onQueued,
  });
}

export interface UseBrushStrokeSessionParams {
  disabled: boolean;
  activeSessionId?: string | null;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  interactionRef: React.MutableRefObject<HTMLDivElement | null>;
  isDrawingRef: React.MutableRefObject<boolean>;
  lastStrokeEndRef: React.MutableRefObject<LastStrokeEndState | null>;
  panRef: React.MutableRefObject<{ x: number; y: number }>;
  zoomRef: React.MutableRefObject<number>;
  rotationRef: React.MutableRefObject<number>;
  flipXRef: React.MutableRefObject<boolean>;
  flipYRef: React.MutableRefObject<boolean>;
  toolOverrideRef: React.MutableRefObject<ToolType | undefined>;
  brushSettingsOverrideRef: React.MutableRefObject<BrushSettings | undefined>;
  colorModeRef: React.MutableRefObject<CanvasColorMode>;
  activeLayerIdRef: React.MutableRefObject<string>;
  activeLayerLockedRef: React.MutableRefObject<boolean>;
  activeLayerVisibleRef: React.MutableRefObject<boolean>;
  dimensionsRef: React.MutableRefObject<CanvasDimensions>;
  selectionRef: React.MutableRefObject<CanvasSelection | null>;
  isMaskModeRef: React.MutableRefObject<boolean>;
  layersRef: React.MutableRefObject<LayerItem[] | undefined>;
  rulerRef: React.MutableRefObject<PerspectiveRuler | null | undefined>;
  straightRulerRef?: React.MutableRefObject<StraightRuler | null | undefined>;
  onActiveConstraintAxisChangeRef: React.MutableRefObject<
    ((axis: ConstraintAxis | null) => void) | undefined
  >;
  onQuickShapePreviewChangeRef?: React.MutableRefObject<
    ((preview: QuickShapePreviewState | null) => void) | undefined
  >;
  onUpdateLayerThumbnail: (layerId: string) => void;
  onUpdateMaskThumbnailRef: React.MutableRefObject<
    ((layerId: string, immediate?: boolean, skipVersionBump?: boolean) => void) | undefined
  >;
  onCollabStrokeStartRef: React.MutableRefObject<
    | ((
        strokeId: string,
        layerId: string,
        brushSettings: BrushSettings,
        tool: ToolType,
        startPoint: Point,
        extras?: CollabStrokeStartExtras
      ) => void)
    | undefined
  >;
  onCollabStrokeChunkRef: React.MutableRefObject<
    ((strokeId: string, points: Point[]) => void) | undefined
  >;
  onCollabStrokeFinishRef: React.MutableRefObject<
    | ((
        strokeId: string,
        layerId: string,
        endPoint: Point,
        dirtyRect?: DirtyRect,
        vectorStroke?: VectorStroke,
        options?: CollabStrokeFinishOptions
      ) => void)
    | undefined
  >;
  onCollabCursorMoveRef: React.MutableRefObject<
    ((x: number, y: number, isDrawing: boolean, tool: ToolType) => void) | undefined
  >;
  pushHistoryStep: PushHistoryStepFn;
  flushPendingHistoryTasks: () => void;
  enqueueHistoryTask: (task: () => void) => void;
}

export interface UseBrushStrokeSessionResult {
  abortActiveStroke: () => void;
  handlePointerDown: (e: React.PointerEvent<HTMLElement>, coalescedEvents?: PointerEvent[]) => void;
  handlePointerMove: (
    e: React.PointerEvent<HTMLElement>,
    coalescedEvents?: PointerEvent[],
    predictedEvents?: PointerEvent[]
  ) => void;
  handlePointerUp: (e: React.PointerEvent<HTMLElement>) => void;
  handlePointerCancel: (e: React.PointerEvent<HTMLElement>) => void;
  handlePointerEnter: () => void;
  handlePointerLeave: () => void;
}

/**
 * Phase 5 Stroke Session Coordinator:
 * - 100% of raster & layer-mask brush strokes execute natively in Rust + wgpu (`crates/ink-engine`).
 * - This hook bridges native Rust stroke commits (`native-engine://stroke-committed`) into
 *   artwork time tracking, Shift+click anchor memory, and collaborative multiplayer sync.
 * - Handles lightweight DOM pointer capture strictly for Vector layers (`layer.type === 'vector'`).
 */
export function useBrushStrokeSession(
  params: UseBrushStrokeSessionParams
): UseBrushStrokeSessionResult {
  const {
    disabled,
    activeSessionId,
    viewportRef,
    interactionRef,
    isDrawingRef,
    panRef,
    zoomRef,
    rotationRef,
    flipXRef,
    flipYRef,
    toolOverrideRef,
    brushSettingsOverrideRef,
    dimensionsRef,
    onActiveConstraintAxisChangeRef,
    onQuickShapePreviewChangeRef,
  } = params;

  const paramsRef = useRef<UseBrushStrokeSessionParams>(params);
  paramsRef.current = params;

  const vectorStateRef = useRef<{
    activePointerId: number | null;
    strokeId: string | null;
    points: Point[];
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    cachedRect: DOMRect | null;
    statRaf: number | null;
    pendingStat: { x: number | null; y: number | null; pressure: number; clientX?: number; clientY?: number } | null;
    /** The vector stroke was announced to peers (STROKE_START sent). */
    liveAnnounced: boolean;
    liveLayerId: string | null;
    livePending: Point[];
    liveLastFlush: number;
  }>({
    activePointerId: null,
    strokeId: null,
    points: [],
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    cachedRect: null,
    statRaf: null,
    pendingStat: null,
    liveAnnounced: false,
    liveLayerId: null,
    livePending: [],
    liveLastFlush: 0,
  });

  /**
   * Native strokes announced live (STROKE_START already sent from the engine's live-stroke
   * event) and their latest streamed point: the commit must not announce them again, and a
   * cancel must tell peers to drop the draft.
   */
  const liveStartedStrokeIdsRef = useRef<Map<string, { layerId: string; last: Point }>>(new Map());

  /** Rust-first vector runtime: streams raw canvas-local CSS px pointer samples to
   *  `native_engine_vector_*` so vello_gpu can render the live stroke. */
  const vectorBatcherRef = useRef<VectorInputBatcher>(new VectorInputBatcher());

  const buildVectorStyle = useCallback(
    (bs: BrushSettings, isEraser: boolean): ActiveVectorToolStyle => {
      // Match the layer/canvas color mode exactly like the raster commit path.
      const p = paramsRef.current;
      const activeLayer = p.layersRef.current?.find((l) => l.id === p.activeLayerIdRef.current);
      const isMonochrome =
        p.colorModeRef.current === 'monochrome' ||
        activeLayer?.expressionColor === 'monochrome';
      const color = enforceColorMode(
        bs.color,
        isMonochrome ? 'monochrome' : p.colorModeRef.current
      );
      // Screen-space brush size: calculate effective canvas width based on zoom
      const baseBrushSize = bs.size || 10;
      const currentZoom = zoomRef.current;
      const effectiveCanvasPx = bs.brushSizeSpecifiedByScreen
        ? Math.max(0.05, Math.min(2000.0, baseBrushSize / Math.max(0.05, currentZoom)))
        : baseBrushSize;
      return {
        tool: isEraser ? 'eraser' : bs.preset?.startsWith('pencil') ? 'pencil' : 'brush',
        curveType: 'catmull-rom',
        color,
        baseWidth: effectiveCanvasPx,
        opacity: bs.opacity ?? 1.0,
        capStyle: bs.vectorCapStyle ?? 'round',
        joinStyle: bs.vectorJoinStyle ?? 'round',
        // CSP 0..50 stabilization scale — the native pipeline clamps internally.
        stabilization: bs.stabilization ?? 0,
        // Full brush pipeline config: Rust falls back to the engine's full brush
        // for any field left undefined here.
        usePressure: bs.usePressure !== false,
        minSizeFactor: bs.minSizeFactor ?? 0.1,
        pressureCurveGamma: bs.pressureCurveGamma,
        pressureSmoothing: bs.pressureSmoothing,
        pressureInputMin: bs.pressureInputMin,
        pressureInputMax: bs.pressureInputMax,
        ignoreGlobalPressureCurve: bs.ignoreGlobalPressureCurve,
        smoothing: bs.smoothing !== false,
        sharpCorners: bs.sharpCorners,
        postCorrection: bs.postCorrection,
        taper: bs.taper,
        simplifyTolerance: bs.simplifyTolerance ?? 0.35,
        zoom: zoomRef.current,
      };
    },
    [zoomRef]
  );

  const getTool = useCallback(
    (): ToolType => toolOverrideRef.current ?? useToolStore.getState().tool,
    [toolOverrideRef]
  );

  const getBrushSettings = useCallback(
    (): BrushSettings =>
      brushSettingsOverrideRef.current ?? useToolStore.getState().brushSettings,
    [brushSettingsOverrideRef]
  );

  const dispatchPointerStat = useCallback(
    (x: number | null, y: number | null, pressure: number, clientX?: number, clientY?: number) => {
      const s = vectorStateRef.current;
      s.pendingStat = { x, y, pressure, clientX, clientY };
      if (s.statRaf !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        s.statRaf = requestAnimationFrame(() => {
          s.statRaf = null;
          const detail = s.pendingStat;
          if (detail && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('canvas-pointer-stat', { detail }));
          }
        });
      }
    },
    []
  );

  const getCanvasPoint = useCallback(
    (e: React.PointerEvent<HTMLElement> | PointerEvent): Point => {
      const s = vectorStateRef.current;
      const vp = viewportRef.current;
      const rect = s.cachedRect ?? vp?.getBoundingClientRect() ?? null;
      const dims = dimensionsRef.current;
      const pos = rect
        ? screenToCanvas(
            e.clientX,
            e.clientY,
            rect,
            panRef.current,
            zoomRef.current,
            rotationRef.current,
            dims,
            flipXRef.current,
            flipYRef.current
          )
        : { x: e.clientX, y: e.clientY };
      const bs = getBrushSettings();
      const rawPressure =
        e.pointerType === 'mouse' ? 0.8 : Math.max(0.02, Math.min(1, e.pressure || 0.5));
      const globalCurve = useUiStore.getState().appSettings.pressureCurve;
      const mappedPressure =
        bs.usePressure !== false
          ? evaluatePenPressureCurve(
              rawPressure,
              {
                pressureCurve: resolveEffectiveBrushPressureCurve(bs),
                pressureCurveGamma: bs.pressureCurveGamma,
                pressureInputMin: bs.pressureInputMin,
                pressureInputMax: bs.pressureInputMax,
                ignoreGlobalPressureCurve: bs.ignoreGlobalPressureCurve,
              },
              globalCurve
            )
          : rawPressure;
      const minF = bs.minSizeFactor ?? 0.1;
      const width =
        bs.usePressure !== false
          ? Math.max(0.5, (bs.size || 10) * (minF + (1 - minF) * mappedPressure))
          : Math.max(0.5, bs.size || 10);
      return {
        x: pos.x,
        y: pos.y,
        pressure: mappedPressure,
        width,
        tiltX: e.tiltX ?? 0,
        tiltY: e.tiltY ?? 0,
        twist: e.twist ?? 0,
        timestamp: e.timeStamp || performance.now(),
      };
    },
    [dimensionsRef, flipXRef, flipYRef, getBrushSettings, panRef, rotationRef, viewportRef, zoomRef]
  );

  const abortActiveStroke = useCallback(() => {
    const s = vectorStateRef.current;
    // Rust-first vector runtime: discard any in-engine stroke.
    vectorBatcherRef.current.cancel();
    if (s.liveAnnounced && s.strokeId && s.liveLayerId) {
      // Peers already show this vector stroke live: tell them to drop it.
      const last = s.points[s.points.length - 1];
      if (last) {
        paramsRef.current.onCollabStrokeFinishRef.current?.(
          s.strokeId,
          s.liveLayerId,
          last,
          undefined,
          undefined,
          { expectedTileCount: 0, cancelled: true }
        );
      }
    }
    s.liveAnnounced = false;
    s.liveLayerId = null;
    s.livePending = [];
    if (
      s.activePointerId !== null &&
      interactionRef.current?.hasPointerCapture?.(s.activePointerId)
    ) {
      try {
        interactionRef.current.releasePointerCapture(s.activePointerId);
      } catch {
        // Ignore release errors
      }
    }
    s.activePointerId = null;
    s.strokeId = null;
    s.points = [];
    s.minX = Infinity;
    s.minY = Infinity;
    s.maxX = -Infinity;
    s.maxY = -Infinity;
    isDrawingRef.current = false;
    onActiveConstraintAxisChangeRef.current?.(null);
    onQuickShapePreviewChangeRef?.current?.(null);
    recoveryService.setDrawingActive(false);
    uiStoreActions.setIsDrawing(false);
  }, [
    interactionRef,
    isDrawingRef,
    onActiveConstraintAxisChangeRef,
    onQuickShapePreviewChangeRef,
  ]);

  useEffect(() => {
    if (disabled) {
      abortActiveStroke();
    }
  }, [disabled, abortActiveStroke]);

  useEffect(() => {
    const handleResize = () => {
      vectorStateRef.current.cachedRect = null;
    };
    window.addEventListener('resize', handleResize);
    window.addEventListener('scroll', handleResize, true);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('scroll', handleResize, true);
    };
  }, []);

  useEffect(() => {
    return () => {
      abortActiveStroke();
      const s = vectorStateRef.current;
      if (s.statRaf !== null) {
        cancelAnimationFrame(s.statRaf);
        s.statRaf = null;
      }
      recoveryService.setDrawingActive(false);
      uiStoreActions.setIsDrawing(false);
    };
  }, [activeSessionId, abortActiveStroke]);

  useEffect(() => {
    const handleFocusLoss = () => {
      if (isDrawingRef.current) {
        abortActiveStroke();
      }
      if (recoveryService.getIsDrawingActive()) {
        recoveryService.notifyNativeStrokeEnd();
      }
    };
    window.addEventListener('blur', handleFocusLoss);
    return () => {
      window.removeEventListener('blur', handleFocusLoss);
    };
  }, [abortActiveStroke, isDrawingRef]);

  // Subscribe to committed native Rust DX12 strokes for artwork stats, Shift+click anchor & collab sync
  useEffect(() => {
    const unsubCommitted = subscribeNativeStrokeCommitted((ev) => {
      const curDocId = paramsRef.current.activeSessionId;
      if (curDocId && ev.docId && ev.docId !== curDocId) return;
      artworkTimeTracker.recordArtworkAction();
      const rawPts = ev.points;
      if (rawPts && rawPts.length > 0) {
        const rawLast = rawPts[rawPts.length - 1];
        paramsRef.current.lastStrokeEndRef.current = {
          x: rawLast.x,
          y: rawLast.y,
          pressure: rawLast.pressure,
          width: rawLast.width,
          layerId: ev.layerId,
        };
      }
      // Avoid allocating/mapping point arrays when not in a multiplayer session
      if (!multiplayerService.isConnected()) return;

      // Real history stroke id (`stroke-<seed>`), so a peer's selective undo can address it.
      const strokeId = ev.strokeId || ev.entryId || `native-${Date.now()}`;
      const layerId = ev.layerId;
      const dirtyRect = ev.dirtyRect;
      const docId = ev.docId ?? null;
      const onStart = paramsRef.current.onCollabStrokeStartRef.current;
      const onFinish = paramsRef.current.onCollabStrokeFinishRef.current;

      const live = liveStartedStrokeIdsRef.current.get(strokeId);
      if (live) {
        // Already announced (and streamed) live: no second STROKE_START. STROKE_FINISH follows
        // the stroke's tiles on the wire so peers can hand the draft over to them atomically.
        liveStartedStrokeIdsRef.current.delete(strokeId);
        const end = rawPts && rawPts.length > 0 ? nativePointToPoint(rawPts[rawPts.length - 1]) : live.last;
        syncCommittedNativeStroke(ev, strokeId, docId, () => {
          paramsRef.current.onCollabStrokeFinishRef.current?.(strokeId, layerId, end, dirtyRect);
        });
        return;
      }

      if (!rawPts || rawPts.length === 0 || !onStart || !onFinish) {
        // No stroke endpoints to announce: the pixels must still reach peers.
        syncCommittedNativeStroke(ev, strokeId, docId);
        return;
      }

      const first = nativePointToPoint(rawPts[0]);
      const last = nativePointToPoint(rawPts[rawPts.length - 1]);
      const bs = getBrushSettings();
      const tool = getTool();
      // Not announced live (e.g. a mask stroke, or collab points were off): announce it now; the
      // pixels themselves travel as tiles, so peers draw no draft for it.
      onStart(strokeId, layerId, bs, tool, first, { noDraft: true });
      // STROKE_FINISH is emitted only once the stroke's tiles are queued, so it is ordered after
      // them on the wire and carries the exact expected tile count.
      syncCommittedNativeStroke(ev, strokeId, docId, () => {
        paramsRef.current.onCollabStrokeFinishRef.current?.(strokeId, layerId, last, dirtyRect);
      });
    });
    // Live strokes (collab sessions only): the engine streams the stabilized points while the
    // pen is down, so peers draw a live draft at the right place in their layer stack.
    const isOtherDoc = (docId?: string | null) => {
      const curDocId = paramsRef.current.activeSessionId;
      return Boolean(curDocId && docId && docId !== curDocId);
    };
    const unsubLiveStart = subscribeNativeCollabLiveStrokeStart((ev) => {
      if (isOtherDoc(ev.docId) || !multiplayerService.isConnected()) return;
      const onStart = paramsRef.current.onCollabStrokeStartRef.current;
      if (!onStart || !ev.strokeId) return;
      const first = nativePointToPoint(ev.firstPoint);
      onStart(ev.strokeId, ev.layerId, getBrushSettings(), getTool(), first, {
        symmetryRuler: ev.symmetryRuler ?? null,
      });
      liveStartedStrokeIdsRef.current.set(ev.strokeId, { layerId: ev.layerId, last: first });
    });
    const unsubLiveChunk = subscribeNativeCollabLiveStrokeChunk((ev) => {
      const live = liveStartedStrokeIdsRef.current.get(ev.strokeId);
      if (!live || !ev.points || ev.points.length === 0) return;
      const pts = ev.points.map(nativePointToPoint);
      live.last = pts[pts.length - 1];
      paramsRef.current.onCollabStrokeChunkRef.current?.(ev.strokeId, pts);
    });
    const unsubLiveCancel = subscribeNativeCollabLiveStrokeCancel((ev) => {
      const live = liveStartedStrokeIdsRef.current.get(ev.strokeId);
      if (!live) return;
      liveStartedStrokeIdsRef.current.delete(ev.strokeId);
      paramsRef.current.onCollabStrokeFinishRef.current?.(
        ev.strokeId,
        live.layerId,
        live.last,
        undefined,
        undefined,
        { expectedTileCount: 0, cancelled: true }
      );
    });
    return () => {
      unsubCommitted();
      unsubLiveStart();
      unsubLiveChunk();
      unsubLiveCancel();
    };
  }, [getBrushSettings, getTool]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const p = paramsRef.current;
      if (p.disabled || e.button !== 0) return;
      const tool = getTool();
      if (tool !== 'brush' && tool !== 'decoration' && tool !== 'eraser') return;
      if (p.activeLayerLockedRef.current || !p.activeLayerVisibleRef.current) return;

      const activeLayer = p.layersRef.current?.find((l) => l.id === p.activeLayerIdRef.current);
      // Raster & mask-mode strokes are owned 100% by native Rust DX12 `ink-engine`.
      // DOM pointer capture here handles ONLY vector layers.
      if (!activeLayer || activeLayer.type !== 'vector' || isPixelOnlyVectorLayer(activeLayer)) return;

      e.preventDefault();
      const s = vectorStateRef.current;
      s.cachedRect = viewportRef.current?.getBoundingClientRect() ?? null;
      const pt = getCanvasPoint(e);
      s.activePointerId = e.pointerId;
      s.strokeId = `vec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      s.points = [pt];
      s.minX = pt.x - pt.width;
      s.minY = pt.y - pt.width;
      s.maxX = pt.x + pt.width;
      s.maxY = pt.y + pt.width;
      isDrawingRef.current = true;

      // Live vector preview: reset state and configure brush for the overlay.
      // When the Rust batcher is active (docId + cachedRect), vello_gpu draws the
      // stabilized in-flight stroke in the layer's z-order — skip the Canvas2D
      // raw-point overlay so the user never sees a twin unstabilized line.
      const bsDown = getBrushSettings();
      resetVectorLivePreview();
      const docId = documentStore.getActiveDocumentId();
      const rustBatcherActive = Boolean(docId && s.cachedRect);
      if (tool !== 'eraser') {
        setVectorLiveBrushSettings({
          color: bsDown.color,
          baseWidth: bsDown.size || 10,
          usePressure: bsDown.usePressure !== false,
          minSizeFactor: bsDown.minSizeFactor ?? 0.1,
          capStyle: bsDown.vectorCapStyle,
          joinStyle: bsDown.vectorJoinStyle,
          opacity: bsDown.opacity ?? 1.0,
        });
        if (!rustBatcherActive) {
          pushVectorLivePoint(pt);
        }
      }
      recoveryService.setDrawingActive(true);
      uiStoreActions.setIsDrawing(true);

      // Live vector stroke for peers (the vector eraser removes whole strokes: no live draft).
      s.liveAnnounced = false;
      s.liveLayerId = null;
      s.livePending = [];
      s.liveLastFlush = performance.now();
      const onStart = p.onCollabStrokeStartRef.current;
      if (tool !== 'eraser' && onStart && multiplayerService.isConnected()) {
        onStart(s.strokeId, activeLayer.id, getBrushSettings(), tool, pt);
        s.liveAnnounced = true;
        s.liveLayerId = activeLayer.id;
      }

      try {
        interactionRef.current?.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore pointer capture errors
      }

      // Rust-first vector runtime: stream the raw first sample to the engine so
      // vello_gpu can render the live stroke from the very first contact.
      if (docId && s.cachedRect && s.strokeId) {
        void vectorBatcherRef.current.begin(
          docId,
          activeLayer.id,
          s.strokeId,
          buildVectorStyle(bsDown, tool === 'eraser'),
          e.nativeEvent,
          s.cachedRect
        );
      }
    },
    [getBrushSettings, getCanvasPoint, getTool, interactionRef, isDrawingRef, viewportRef, buildVectorStyle]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>, coalescedEvents?: PointerEvent[]) => {
      const p = paramsRef.current;
      const s = vectorStateRef.current;
      const pt = getCanvasPoint(e);
      dispatchPointerStat(
        Number.isFinite(pt.x) ? Math.round(pt.x) : null,
        Number.isFinite(pt.y) ? Math.round(pt.y) : null,
        pt.pressure,
        e.clientX,
        e.clientY
      );
      p.onCollabCursorMoveRef.current?.(pt.x, pt.y, isDrawingRef.current, getTool());

      if (!isDrawingRef.current || e.pointerId !== s.activePointerId) return;
      const samples =
        coalescedEvents && coalescedEvents.length > 0
          ? coalescedEvents.map((ce) => getCanvasPoint(ce))
          : [pt];

      for (const sample of samples) {
        s.points.push(sample);
        s.minX = Math.min(s.minX, sample.x - sample.width);
        s.minY = Math.min(s.minY, sample.y - sample.width);
        s.maxX = Math.max(s.maxX, sample.x + sample.width);
        s.maxY = Math.max(s.maxY, sample.y + sample.width);
        // Live vector preview: push to the shared mutable state (no React re-render).
        // Skipped when the Rust batcher owns the live stroke (vello_gpu renders the
        // stabilized in-flight geometry) — no twin raw + stabilized lines.
        if (!(documentStore.getActiveDocumentId() && s.cachedRect)) {
          pushVectorLivePoint(sample);
        }
      }
      // Rust-first vector runtime: stream coalesced raw samples to the engine.
      if (s.cachedRect) {
        vectorBatcherRef.current.pushEvent(e.nativeEvent, s.cachedRect);
      }
      if (s.liveAnnounced && s.strokeId) {
        for (const sample of samples) s.livePending.push(sample);
        const now = performance.now();
        if (now - s.liveLastFlush >= VECTOR_LIVE_CHUNK_INTERVAL_MS && s.livePending.length > 0) {
          const pts = s.livePending;
          s.livePending = [];
          s.liveLastFlush = now;
          p.onCollabStrokeChunkRef.current?.(s.strokeId, pts);
        }
      }
    },
    [dispatchPointerStat, getCanvasPoint, getTool, isDrawingRef]
  );

  const handlePointerUp = useCallback(
    async (e: React.PointerEvent<HTMLElement>) => {
      const p = paramsRef.current;
      const s = vectorStateRef.current;
      if (!isDrawingRef.current || e.pointerId !== s.activePointerId) return;

      e.preventDefault();
      if (interactionRef.current?.hasPointerCapture?.(e.pointerId)) {
        try {
          interactionRef.current.releasePointerCapture(e.pointerId);
        } catch {
          // Ignore release errors
        }
      }

      // Rust-first vector runtime: flush remaining raw samples and end the engine
      // stroke BEFORE the JS-side hybrid commit reads the final state.
      const endResult = await vectorBatcherRef.current.end();

      const activeLayer = p.layersRef.current?.find((l) => l.id === p.activeLayerIdRef.current);
      const bs = getBrushSettings();
      const tool = getTool();
      const isEraser = tool === 'eraser';
      const isPencil = Boolean(!isEraser && bs.preset?.startsWith('pencil'));
      const isMonochrome =
        p.colorModeRef.current === 'monochrome' || activeLayer?.expressionColor === 'monochrome';
      const strokeColor = enforceColorMode(
        bs.color,
        isMonochrome ? 'monochrome' : p.colorModeRef.current
      );

      try {
        if (activeLayer && activeLayer.type === 'vector' && s.points.length > 0) {
          let vecStroke: VectorStroke | undefined;
          if (!isEraser && endResult?.stroke) {
            // Rust single source of truth: the engine already finalized the
            // geometry (NativeStrokePipeline stabilization + CSP taper +
            // width-aware RDP). Mirror it into the layer state for PDF export /
            // collab / recovery / thumbnail — NO JS re-stabilization or
            // re-simplification.
            vecStroke = endResult.stroke;
            const prevStrokes = [...(activeLayer.vectorStrokes || [])];
            const updatedStrokes = [...prevStrokes, vecStroke];
            activeLayer.vectorStrokes = updatedStrokes;
            const b = vecStroke.bounds;
            const dims = p.dimensionsRef.current;
            const vPad = Math.ceil(Math.max(16, bs.size || 10));
            const vx = Math.max(0, Math.floor(b.minX - vPad));
            const vy = Math.max(0, Math.floor(b.minY - vPad));
            const vw = Math.max(0, Math.min(dims.width, Math.ceil(b.maxX + vPad)) - vx);
            const vh = Math.max(0, Math.min(dims.height, Math.ceil(b.maxY + vPad)) - vy);
            p.pushHistoryStep(
              isPencil ? 'pencil' : 'brush',
              bs.brushName ? td(bs.brushName) : isPencil ? t('Vector Pencil') : t('Vector Pen'),
              null,
              null,
              p.activeLayerIdRef.current,
              vw > 0 && vh > 0
                ? { x: vx, y: vy, width: vw, height: vh }
                : { x: 0, y: 0, width: dims.width, height: dims.height },
              undefined,
              { before: prevStrokes, after: updatedStrokes },
              undefined,
              s.strokeId || String(vecStroke.vecNum)
            );
          } else {
            // Fallback (e.g. unit tests without the native engine): JS-side commit.
            vecStroke = commitVectorStrokeOrErase({
              activeLayer,
              currentLayerId: p.activeLayerIdRef.current,
              allPoints: s.points,
              bs,
              isEraser,
              isPencil,
              isMonochrome,
              strokeColor,
              dims: p.dimensionsRef.current,
              mergedDirty: {
                minX: s.minX,
                minY: s.minY,
                maxX: s.maxX,
                maxY: s.maxY,
              },
              strokeId: s.strokeId,
              pushHistoryStep: p.pushHistoryStep,
              zoom: zoomRef.current,
            });
          }
          // Clear the live preview overlay after commit
          clearVectorLivePreview();
          // Rust-first: the batcher already committed the stroke to the engine
          // (native_engine_vector_end); no JS→Rust mesh sync needed for new strokes.
          artworkTimeTracker.recordArtworkAction();
          p.onUpdateLayerThumbnail(p.activeLayerIdRef.current);
          const last = s.points[s.points.length - 1];
          p.lastStrokeEndRef.current = {
            x: last.x,
            y: last.y,
            pressure: last.pressure,
            width: last.width,
            layerId: p.activeLayerIdRef.current,
          };
          if (s.liveAnnounced && s.strokeId && s.livePending.length > 0) {
            p.onCollabStrokeChunkRef.current?.(s.strokeId, s.livePending);
          }
          s.livePending = [];
          p.onCollabStrokeFinishRef.current?.(
            s.strokeId || `vec-${Date.now()}`,
            p.activeLayerIdRef.current,
            last,
            undefined,
            vecStroke,
            // Announced live but nothing was committed: peers drop the draft.
            s.liveAnnounced && !vecStroke ? { expectedTileCount: 0, cancelled: true } : undefined
          );
        }
      } finally {
        s.liveAnnounced = false;
        s.liveLayerId = null;
        s.livePending = [];
        s.activePointerId = null;
        s.strokeId = null;
        s.points = [];
        isDrawingRef.current = false;
        recoveryService.setDrawingActive(false);
        uiStoreActions.setIsDrawing(false);
      }
    },
    [getBrushSettings, getTool, interactionRef, isDrawingRef]
  );

  const handlePointerEnter = useCallback(() => {
    vectorStateRef.current.cachedRect = viewportRef.current?.getBoundingClientRect() ?? null;
  }, [viewportRef]);

  const handlePointerLeave = useCallback(() => {
    if (!isDrawingRef.current) {
      dispatchPointerStat(null, null, 0);
      // Hide our ghost cursor on peers' canvases (no-op while the native pointer stream is live;
      // the Rust engine reports hover-leave itself in that case).
      if (multiplayerService.isConnected()) {
        multiplayerService.sendCursorHide();
      }
    }
  }, [dispatchPointerStat, isDrawingRef]);

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const s = vectorStateRef.current;
      if (!isDrawingRef.current || e.pointerId !== s.activePointerId) return;

      // Clear the live preview overlay
      clearVectorLivePreview();

      // Rust-first vector runtime: discard the in-engine stroke.
      vectorBatcherRef.current.cancel();

      // Cancel collab live stroke if announced
      if (s.liveAnnounced && s.strokeId && s.liveLayerId) {
        const last = s.points[s.points.length - 1];
        if (last) {
          paramsRef.current.onCollabStrokeFinishRef.current?.(
            s.strokeId,
            s.liveLayerId,
            last,
            undefined,
            undefined,
            { expectedTileCount: 0, cancelled: true }
          );
        }
      }

      // Release pointer capture and reset state (same as pointerup, but without committing the stroke)
      try {
        if (interactionRef.current?.hasPointerCapture?.(e.pointerId)) {
          interactionRef.current.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore release errors
      }

      s.liveAnnounced = false;
      s.liveLayerId = null;
      s.livePending = [];
      s.activePointerId = null;
      s.strokeId = null;
      s.points = [];
      s.minX = Infinity;
      s.minY = Infinity;
      s.maxX = -Infinity;
      s.maxY = -Infinity;
      isDrawingRef.current = false;
      recoveryService.setDrawingActive(false);
      uiStoreActions.setIsDrawing(false);
    },
    [interactionRef, isDrawingRef]
  );

  return {
    abortActiveStroke,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handlePointerEnter,
    handlePointerLeave,
  };
}
