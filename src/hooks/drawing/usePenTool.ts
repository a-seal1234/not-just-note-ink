import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CanvasColorMode,
  CanvasDimensions,
  CanvasSelection,
  LayerItem,
  PenPathSession,
  Point2D,
  VectorKnot,
  VectorStroke,
} from '../../types/editor';
import { isPixelOnlyVectorLayer } from '../../types/editor';
import {
  computeBezierPathBounds,
  findClosestPointOnBezierPath,
  insertBezierAnchorAt,
  moveBezierAnchor,
  moveBezierHandle,
  toggleBezierAnchorSmooth,
} from '../../utils/bezierEngine';
import { documentStore } from '../../utils/documentStore';
import {
  isTauriDesktopRuntime,
  nativeRasterizeBezier,
  nativeRasterizeVectorLayer,
} from '../../utils/nativeEngineBridge';
import { bakeVectorStrokeRegionToGrid } from '../../utils/vectorLayerRenderer';
import { syncVectorMesh } from '../../utils/vectorMeshSync';
import { toNativeVectorStrokes } from './useVectorDrawing';
import { multiplayerService } from '../../services/multiplayerService';
import { interactiveToolBridge, toolStoreActions, useToolStore } from '../../stores';
import { t } from '../../i18n';
import type { PushHistoryStepFn } from './types';

export interface UsePenToolParams {
  dimensions: CanvasDimensions;
  colorMode: CanvasColorMode;
  activeLayer: LayerItem | undefined;
  activeLayerId: string;
  selection: CanvasSelection | null;
  zoomRef: React.MutableRefObject<number>;
  flushPendingHistoryTasks?: () => void;
  isLayerEffectivelyVisible: (layer: LayerItem) => boolean;
  getCanvasCoords: (e: React.PointerEvent<HTMLElement> | PointerEvent) => Point2D;
  updateLayerThumbnail: (layerId: string, immediate?: boolean) => void;
  pushHistoryStep: PushHistoryStepFn;
  showToast?: (msg: string) => void;
}

export interface UsePenToolResult {
  penSession: PenPathSession | null;
  setPenSession: React.Dispatch<React.SetStateAction<PenPathSession | null>>;
  handleCommitPenPath: () => void;
  handleCancelPenPath: () => void;
  handleClosePenPath: () => void;
  handleDeleteSelectedAnchor: () => void;
  handleToggleSelectedAnchorSmooth: () => void;
  handlePenPointerDown: (e: React.PointerEvent<HTMLElement>, pt: Point2D) => boolean;
  handlePenPointerMove: (e: React.PointerEvent<HTMLElement>) => boolean;
  handlePenPointerUp: (e: React.PointerEvent<HTMLElement>) => boolean;
}

type PenDragState =
  | { kind: 'placing-handle'; anchorIndex: number; origin: Point2D }
  | { kind: 'move-anchor'; anchorIndex: number }
  | { kind: 'move-handle'; anchorIndex: number; which: 'in' | 'out' }
  | null;

function resolvePenFillColor(
  fillEnabled: boolean,
  fillColorMode: 'primary' | 'secondary' | 'custom',
  customFillColor: string,
  primaryColor: string,
  secondaryColor: string
): string | null {
  if (!fillEnabled) return null;
  if (fillColorMode === 'primary') return primaryColor || '#000000';
  if (fillColorMode === 'secondary') return secondaryColor || '#ffffff';
  return customFillColor || '#ffffff';
}

export function usePenTool({
  dimensions,
  activeLayer,
  activeLayerId,
  zoomRef,
  flushPendingHistoryTasks,
  isLayerEffectivelyVisible,
  getCanvasCoords,
  updateLayerThumbnail,
  pushHistoryStep,
  showToast,
}: UsePenToolParams): UsePenToolResult {
  const [penSession, setPenSession] = useState<PenPathSession | null>(null);
  const penSessionRef = useRef<PenPathSession | null>(null);
  penSessionRef.current = penSession;

  const dragRef = useRef<PenDragState>(null);
  const lastClickRef = useRef<{ time: number; x: number; y: number }>({ time: 0, x: 0, y: 0 });

  const handleCancelPenPath = useCallback(() => {
    dragRef.current = null;
    setPenSession(null);
  }, []);

  const handleClosePenPath = useCallback(() => {
    setPenSession((prev) => {
      if (!prev || prev.knots.length < 2) return prev;
      return { ...prev, closed: !prev.closed };
    });
  }, []);

  const handleDeleteSelectedAnchor = useCallback(() => {
    setPenSession((prev) => {
      if (!prev || prev.knots.length === 0) return null;
      const targetIdx =
        prev.selectedAnchorIndex !== null &&
        prev.selectedAnchorIndex >= 0 &&
        prev.selectedAnchorIndex < prev.knots.length
          ? prev.selectedAnchorIndex
          : prev.knots.length - 1;
      const nextKnots = prev.knots.filter((_, i) => i !== targetIdx);
      if (nextKnots.length === 0) return null;
      return {
        ...prev,
        knots: nextKnots,
        closed: nextKnots.length < 2 ? false : prev.closed,
        selectedAnchorIndex: Math.min(targetIdx, nextKnots.length - 1),
      };
    });
  }, []);

  const handleToggleSelectedAnchorSmooth = useCallback(() => {
    setPenSession((prev) => {
      if (!prev || prev.selectedAnchorIndex === null) return prev;
      return {
        ...prev,
        knots: toggleBezierAnchorSmooth(prev.knots, prev.selectedAnchorIndex, prev.closed),
      };
    });
  }, []);

  const handleCommitPenPath = useCallback(() => {
    const session = penSessionRef.current;
    if (!session || session.knots.length < 2) {
      setPenSession(null);
      return;
    }

    if (
      !activeLayer ||
      (activeLayer.type !== 'raster' && activeLayer.type !== 'vector') ||
      isPixelOnlyVectorLayer(activeLayer) ||
      activeLayer.locked ||
      !isLayerEffectivelyVisible(activeLayer)
    ) {
      showToast?.(t('Select an unlocked, visible Raster or Vector layer to commit Bézier path'));
      return;
    }

    const { penSettings, primaryColor, secondaryColor } = useToolStore.getState();
    const strokeColor = penSettings.strokeEnabled ? primaryColor || '#000000' : 'none';
    const fillColor = resolvePenFillColor(
      penSettings.fillEnabled && session.closed,
      penSettings.fillColorMode,
      penSettings.customFillColor,
      primaryColor,
      secondaryColor
    );

    if (strokeColor === 'none' && !fillColor) {
      showToast?.(t('Enable Stroke or Fill (closed path) before committing'));
      return;
    }

    const strokeWidth = Math.max(0.5, penSettings.strokeWidth || 4);
    const syncedKnots: VectorKnot[] = session.knots.map((k) => ({
      ...k,
      width: strokeWidth,
      handleIn: k.handleIn ? { ...k.handleIn } : undefined,
      handleOut: k.handleOut ? { ...k.handleOut } : undefined,
    }));
    const bounds = computeBezierPathBounds(syncedKnots, session.closed);
    const editingVecNum = session.editingStrokeId ? Number(session.editingStrokeId) : 0;

    const bezierStroke: VectorStroke = {
      vecNum: Number.isFinite(editingVecNum) && editingVecNum > 0 ? editingVecNum : 0,
      layerId: activeLayerId,
      visible: true,
      locked: false,
      tool: 'pen',
      curveType: 'bezier',
      closed: session.closed,
      fillColor: fillColor ?? undefined,
      knots: syncedKnots,
      color: strokeColor,
      baseWidth: penSettings.strokeEnabled ? strokeWidth : 0,
      opacity: Math.max(0.05, Math.min(1, penSettings.opacity ?? 1)),
      capStyle: 'round',
      joinStyle: 'round',
      transform: [1, 0, 0, 1, 0, 0],
      bounds,
      rev: 0,
    };

    flushPendingHistoryTasks?.();
    const docId = documentStore.getActiveDocumentId();

    if (activeLayer.type === 'vector') {
      const prevStrokes = [...(activeLayer.vectorStrokes || [])];
      const existingIdx = session.editingStrokeId
        ? prevStrokes.findIndex((s) => String(s.vecNum) === session.editingStrokeId)
        : -1;
      const updatedStrokes =
        existingIdx >= 0
          ? prevStrokes.map((s, idx) => (idx === existingIdx ? bezierStroke : s))
          : [...prevStrokes, bezierStroke];
      activeLayer.vectorStrokes = updatedStrokes;
      // Rust-first: sync the committed Bézier path to the engine's vector state so
      // vello_gpu can render it (the raw-pointer batcher only covers free strokes).
      void syncVectorMesh(docId || '', activeLayerId, updatedStrokes);

      if (isTauriDesktopRuntime()) {
        void nativeRasterizeVectorLayer(
          activeLayerId,
          toNativeVectorStrokes(updatedStrokes),
          true,
          docId
        )
          .then(() => updateLayerThumbnail(activeLayerId, true))
          .catch(() => {});
      } else {
        // Web: incremental bake of ONLY this stroke's dirty rect (bounds +
        // pad) — the shared outline pipeline keeps screen and PDF alike.
        const penPad = Math.ceil(Math.max(16, penSettings.strokeEnabled ? strokeWidth : 8));
        void bakeVectorStrokeRegionToGrid({
          layerId: activeLayerId,
          strokes: updatedStrokes,
          region: {
            x: Math.max(0, Math.floor(bounds.minX - penPad)),
            y: Math.max(0, Math.floor(bounds.minY - penPad)),
            width:
              Math.min(dimensions.width, Math.ceil(bounds.maxX + penPad)) -
              Math.max(0, Math.floor(bounds.minX - penPad)),
            height:
              Math.min(dimensions.height, Math.ceil(bounds.maxY + penPad)) -
              Math.max(0, Math.floor(bounds.minY - penPad)),
          },
          dimensions,
          explicitDocId: docId,
          label: existingIdx >= 0 ? 'edit Bézier path' : 'draw Bézier path',
        })
          .then(() => updateLayerThumbnail(activeLayerId, true))
          .catch(() => {});
      }
      void nativeRasterizeVectorLayer(
        activeLayerId,
        toNativeVectorStrokes(updatedStrokes),
        true,
        docId,
        { before: prevStrokes, after: updatedStrokes }
      )
        .then(() => updateLayerThumbnail(activeLayerId, true))
        .catch(() => {});

      pushHistoryStep(
        'pen',
        existingIdx >= 0 ? t('Edit Bézier Path') : t('Bézier Pen Path'),
        null,
        null,
        activeLayerId,
        undefined,
        undefined,
        { before: prevStrokes, after: updatedStrokes },
        undefined,
        session.editingStrokeId || String(bezierStroke.vecNum)
      );
      if (multiplayerService.isConnected()) {
        multiplayerService.sendLayerUpdate(activeLayerId, { vectorStrokes: updatedStrokes });
      }
      setPenSession(null);
      return;
    }

    // Raster layer commit: native Rust cubic Bézier rasterizer directly into sparse tiles
    void nativeRasterizeBezier(
      {
        anchors: syncedKnots.map((k) => ({
          x: k.x,
          y: k.y,
          handleIn: k.handleIn ? [k.handleIn.x, k.handleIn.y] : null,
          handleOut: k.handleOut ? [k.handleOut.x, k.handleOut.y] : null,
        })),
        closed: session.closed,
        strokeColor: strokeColor === 'none' ? '#000000' : strokeColor,
        fillColor,
        strokeWidth,
        opacity: Math.max(0.05, Math.min(1, penSettings.opacity ?? 1)),
        stroke: penSettings.strokeEnabled,
        fill: Boolean(fillColor),
        antiAlias: true,
        layerId: activeLayerId,
      },
      docId
    )
      .then((res) => {
        if (res?.modified) {
          updateLayerThumbnail(activeLayerId, true);
        }
      })
      .catch(() => {});

    setPenSession(null);
  }, [
    activeLayer,
    activeLayerId,
    dimensions,
    flushPendingHistoryTasks,
    isLayerEffectivelyVisible,
    pushHistoryStep,
    showToast,
    updateLayerThumbnail,
  ]);

  useEffect(() => {
    toolStoreActions.setActivePenSessionMeta(
      penSession?.knots.length ?? 0,
      Boolean(penSession?.closed),
      penSession?.selectedAnchorIndex ?? null
    );
  }, [penSession?.knots.length, penSession?.closed, penSession?.selectedAnchorIndex]);

  useEffect(() => {
    interactiveToolBridge.commitPenPath = handleCommitPenPath;
    interactiveToolBridge.cancelPenPath = handleCancelPenPath;
    interactiveToolBridge.toggleClosePenPath = handleClosePenPath;
    interactiveToolBridge.deleteSelectedPenAnchor = handleDeleteSelectedAnchor;
    interactiveToolBridge.toggleSelectedPenAnchorSmooth = handleToggleSelectedAnchorSmooth;
    return () => {
      interactiveToolBridge.commitPenPath = undefined;
      interactiveToolBridge.cancelPenPath = undefined;
      interactiveToolBridge.toggleClosePenPath = undefined;
      interactiveToolBridge.deleteSelectedPenAnchor = undefined;
      interactiveToolBridge.toggleSelectedPenAnchorSmooth = undefined;
    };
  }, [
    handleCancelPenPath,
    handleClosePenPath,
    handleCommitPenPath,
    handleDeleteSelectedAnchor,
    handleToggleSelectedAnchorSmooth,
  ]);

  useEffect(() => {
    let prevTool = useToolStore.getState().tool;
    return useToolStore.subscribe(() => {
      const curTool = useToolStore.getState().tool;
      if (prevTool === 'pen' && curTool !== 'pen') {
        handleCancelPenPath();
      }
      prevTool = curTool;
    });
  }, [handleCancelPenPath]);

  useEffect(() => {
    if (!penSession) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (
        interactiveToolBridge.cancelTextOpening ||
        (target &&
          (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'))
      ) {
        return;
      }
      if (ev.key === 'Enter') {
        ev.preventDefault();
        handleCommitPenPath();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        handleCancelPenPath();
      } else if (ev.key === 'Backspace' || ev.key === 'Delete') {
        ev.preventDefault();
        ev.stopPropagation();
        handleDeleteSelectedAnchor();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [penSession, handleCancelPenPath, handleCommitPenPath, handleDeleteSelectedAnchor]);

  const handlePenPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, pt: Point2D): boolean => {
      const { tool, penSettings } = useToolStore.getState();
      if (tool !== 'pen') return false;
      e.preventDefault();

      if (
        !activeLayer ||
        (activeLayer.type !== 'raster' && activeLayer.type !== 'vector') ||
        isPixelOnlyVectorLayer(activeLayer) ||
        activeLayer.locked ||
        !isLayerEffectivelyVisible(activeLayer)
      ) {
        showToast?.(t('Select an unlocked, visible Raster or Vector layer to use the Pen Tool'));
        return true;
      }

      try {
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // Ignore
      }

      const invZoom = 1 / Math.max(0.1, zoomRef.current || 1);
      const hitRadius = 11 * invZoom;
      const session = penSessionRef.current;
      const isEditInteraction = penSettings.mode === 'edit' || e.ctrlKey || e.metaKey;

      if (session && isEditInteraction) {
        for (let i = 0; i < session.knots.length; i++) {
          const k = session.knots[i];
          if (k.handleIn && Math.hypot(k.handleIn.x - pt.x, k.handleIn.y - pt.y) <= hitRadius) {
            dragRef.current = { kind: 'move-handle', anchorIndex: i, which: 'in' };
            setPenSession((prev) => (prev ? { ...prev, selectedAnchorIndex: i } : prev));
            return true;
          }
          if (k.handleOut && Math.hypot(k.handleOut.x - pt.x, k.handleOut.y - pt.y) <= hitRadius) {
            dragRef.current = { kind: 'move-handle', anchorIndex: i, which: 'out' };
            setPenSession((prev) => (prev ? { ...prev, selectedAnchorIndex: i } : prev));
            return true;
          }
        }

        for (let i = 0; i < session.knots.length; i++) {
          const k = session.knots[i];
          if (Math.hypot(k.x - pt.x, k.y - pt.y) <= hitRadius) {
            if (e.altKey) {
              setPenSession((prev) =>
                prev
                  ? {
                      ...prev,
                      knots: toggleBezierAnchorSmooth(prev.knots, i, prev.closed),
                      selectedAnchorIndex: i,
                    }
                  : prev
              );
              return true;
            }
            dragRef.current = { kind: 'move-anchor', anchorIndex: i };
            setPenSession((prev) => (prev ? { ...prev, selectedAnchorIndex: i } : prev));
            return true;
          }
        }

        if (session.knots.length >= 2) {
          const closest = findClosestPointOnBezierPath(session.knots, pt, session.closed);
          if (closest && closest.distance <= hitRadius) {
            const { knots: nextKnots, insertedIndex } = insertBezierAnchorAt(
              session.knots,
              closest.segmentIndex,
              closest.t,
              session.closed
            );
            if (insertedIndex >= 0) {
              setPenSession((prev) =>
                prev ? { ...prev, knots: nextKnots, selectedAnchorIndex: insertedIndex } : prev
              );
              dragRef.current = { kind: 'move-anchor', anchorIndex: insertedIndex };
              return true;
            }
          }
        }
        return true;
      }

      if (
        !session &&
        penSettings.mode === 'edit' &&
        activeLayer.type === 'vector' &&
        activeLayer.vectorStrokes
      ) {
        let bestStroke: VectorStroke | null = null;
        let bestDist = hitRadius * 1.4;
        for (const st of activeLayer.vectorStrokes) {
          if (st.visible === false || st.knots.length < 2) continue;
          const hit = findClosestPointOnBezierPath(st.knots, pt, Boolean(st.closed));
          if (hit && hit.distance < bestDist) {
            bestDist = hit.distance;
            bestStroke = st;
          }
        }
        if (bestStroke) {
          setPenSession({
            editingStrokeId: String(bestStroke.vecNum),
            knots: bestStroke.knots.map((k) => ({
              ...k,
              handleIn: k.handleIn ? { ...k.handleIn } : undefined,
              handleOut: k.handleOut ? { ...k.handleOut } : undefined,
            })),
            closed: Boolean(bestStroke.closed),
            selectedAnchorIndex: 0,
            hoverPoint: pt,
          });
          showToast?.(t('Loaded vector path for Bézier editing'));
          return true;
        }
        showToast?.(
          t('Click a vector path to edit, or switch to Draw mode to plot a new Bézier path')
        );
        return true;
      }

      const now = Date.now();
      const isDoubleClick =
        session &&
        session.knots.length >= 2 &&
        now - lastClickRef.current.time < 300 &&
        Math.hypot(pt.x - lastClickRef.current.x, pt.y - lastClickRef.current.y) <= hitRadius * 1.5;
      lastClickRef.current = { time: now, x: pt.x, y: pt.y };

      if (isDoubleClick) {
        handleCommitPenPath();
        return true;
      }

      if (session && !session.closed && session.knots.length >= 2) {
        const first = session.knots[0];
        if (Math.hypot(first.x - pt.x, first.y - pt.y) <= hitRadius) {
          setPenSession((prev) =>
            prev ? { ...prev, closed: true, selectedAnchorIndex: 0 } : prev
          );
          dragRef.current = {
            kind: 'placing-handle',
            anchorIndex: 0,
            origin: { x: first.x, y: first.y },
          };
          return true;
        }
      }

      const newKnot: VectorKnot = {
        x: pt.x,
        y: pt.y,
        pressure: 1,
        width: Math.max(0.5, penSettings.strokeWidth || 4),
        timestamp: now,
        handleIn: undefined,
        handleOut: undefined,
        handleType: 'corner',
      };

      const nextIndex = session ? session.knots.length : 0;
      setPenSession((prev) =>
        prev
          ? {
              ...prev,
              knots: [...prev.knots, newKnot],
              selectedAnchorIndex: nextIndex,
              hoverPoint: pt,
            }
          : {
              editingStrokeId: null,
              knots: [newKnot],
              closed: false,
              selectedAnchorIndex: 0,
              hoverPoint: pt,
            }
      );
      dragRef.current = {
        kind: 'placing-handle',
        anchorIndex: nextIndex,
        origin: { x: pt.x, y: pt.y },
      };
      return true;
    },
    [activeLayer, handleCommitPenPath, isLayerEffectivelyVisible, showToast, zoomRef]
  );

  const handlePenPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      const { tool } = useToolStore.getState();
      if (tool !== 'pen') return false;

      const pt = getCanvasCoords(e);
      const drag = dragRef.current;

      if (!drag) {
        if (penSessionRef.current) {
          setPenSession((prev) => (prev ? { ...prev, hoverPoint: pt } : prev));
        }
        return true;
      }

      if (drag.kind === 'placing-handle') {
        const dist = Math.hypot(pt.x - drag.origin.x, pt.y - drag.origin.y);
        if (dist > 2) {
          const breakSym = e.altKey;
          setPenSession((prev) => {
            if (!prev || drag.anchorIndex >= prev.knots.length) return prev;
            const nextKnots = prev.knots.map((k, idx) => {
              if (idx !== drag.anchorIndex) return k;
              const dx = pt.x - k.x;
              const dy = pt.y - k.y;
              return {
                ...k,
                handleType: breakSym ? ('corner' as const) : ('symmetric' as const),
                handleOut: { x: pt.x, y: pt.y },
                handleIn: breakSym ? k.handleIn : { x: k.x - dx, y: k.y - dy },
              };
            });
            return { ...prev, knots: nextKnots, hoverPoint: pt };
          });
        }
        return true;
      }

      if (drag.kind === 'move-anchor') {
        setPenSession((prev) => {
          if (!prev || drag.anchorIndex >= prev.knots.length) return prev;
          const nextKnots = prev.knots.map((k, idx) =>
            idx === drag.anchorIndex ? moveBezierAnchor(k, pt) : k
          );
          return { ...prev, knots: nextKnots, hoverPoint: pt };
        });
        return true;
      }

      if (drag.kind === 'move-handle') {
        const breakSym = e.altKey;
        setPenSession((prev) => {
          if (!prev || drag.anchorIndex >= prev.knots.length) return prev;
          const nextKnots = prev.knots.map((k, idx) =>
            idx === drag.anchorIndex ? moveBezierHandle(k, drag.which, pt, breakSym) : k
          );
          return { ...prev, knots: nextKnots, hoverPoint: pt };
        });
        return true;
      }

      return true;
    },
    [getCanvasCoords]
  );

  const handlePenPointerUp = useCallback((e: React.PointerEvent<HTMLElement>): boolean => {
    const { tool } = useToolStore.getState();
    if (tool !== 'pen' && !dragRef.current) return false;
    try {
      if ((e.target as HTMLElement).hasPointerCapture?.(e.pointerId)) {
        (e.target as HTMLElement).releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }
    dragRef.current = null;
    return true;
  }, []);

  return {
    penSession,
    setPenSession,
    handleCommitPenPath,
    handleCancelPenPath,
    handleClosePenPath,
    handleDeleteSelectedAnchor,
    handleToggleSelectedAnchorSmooth,
    handlePenPointerDown,
    handlePenPointerMove,
    handlePenPointerUp,
  };
}
