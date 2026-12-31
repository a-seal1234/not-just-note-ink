import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CanvasDimensions, LayerItem, Point2D } from '../../types/editor';
import {
  applyFrameEdit,
  computeExtendDelta,
  edgeOutwardNormal,
  findFollowerEdges,
  findFrame,
  hitTestFrames,
  type FrameEditOp,
  type FrameEditOverlay,
  type FrameFolderFrames,
  type FrameHandle,
  type FrameRef,
} from '../../utils/frameEditGeometry';
import type {
  FrameFolderUpdate,
  UpdateFrameFoldersOptions,
} from '../layerManager/useLayerSpecialLayers';
import { interactiveToolBridge, toolStoreActions, useToolStore } from '../../stores';
import type { SelectedFramePanelStyle } from '../../stores/useToolStore';
import { guardCollabEdit } from '../../utils/collabEditGuard';
import { t } from '../../i18n';

export interface UseFrameEditToolParams {
  dimensions: CanvasDimensions;
  layers: LayerItem[];
  isLayerEffectivelyVisible: (layer: LayerItem) => boolean;
  zoomRef: React.MutableRefObject<number>;
  getCanvasCoords: (e: React.PointerEvent<HTMLElement> | PointerEvent) => Point2D;
  flushPendingHistoryTasks?: () => void;
  updateFrameFolders: (updates: FrameFolderUpdate[], options: UpdateFrameFoldersOptions) => boolean;
  showToast?: (msg: string) => void;
}

export interface UseFrameEditToolResult {
  frameEditOverlay: FrameEditOverlay | null;
  handleFrameEditPointerDown: (e: React.PointerEvent<HTMLElement>, pt: Point2D) => boolean;
  handleFrameEditPointerMove: (e: React.PointerEvent<HTMLElement>) => boolean;
  handleFrameEditPointerUp: (e: React.PointerEvent<HTMLElement>) => boolean;
}

/** Screen pixels the pointer must travel before a press becomes a drag. */
const DRAG_THRESHOLD_PX = 3;

interface FrameDrag {
  ref: FrameRef;
  handle: Exclude<FrameHandle, { kind: 'extend' }>;
  start: Point2D;
  base: FrameFolderFrames[];
  normal: Point2D | null;
  followers: ReturnType<typeof findFollowerEdges>;
  result: FrameFolderFrames[] | null;
}

function isFrameEditActive(): boolean {
  const { tool, frameSettings } = useToolStore.getState();
  return tool === 'frame' && frameSettings.mode === 'edit';
}

function dragLabel(handle: FrameDrag['handle']): string {
  if (handle.kind === 'vertex') return t('Move Panel Corner');
  if (handle.kind === 'edge') return t('Move Panel Edge');
  return t('Move Panel');
}

export function useFrameEditTool({
  dimensions,
  layers,
  isLayerEffectivelyVisible,
  zoomRef,
  getCanvasCoords,
  flushPendingHistoryTasks,
  updateFrameFolders,
  showToast,
}: UseFrameEditToolParams): UseFrameEditToolResult {
  const [selected, setSelected] = useState<FrameRef | null>(null);
  const [preview, setPreview] = useState<FrameFolderFrames[] | null>(null);
  const dragRef = useRef<FrameDrag | null>(null);

  // Editable panels: visible, unlocked frame folders in stack order
  const folders = useMemo<FrameFolderFrames[]>(
    () =>
      layers
        .filter(
          (l) =>
            l.type === 'frame-folder' &&
            !l.locked &&
            (l.comicFrames?.length ?? 0) > 0 &&
            isLayerEffectivelyVisible(l)
        )
        .map((l) => ({ folderId: l.id, frames: l.comicFrames ?? [] })),
    [layers, isLayerEffectivelyVisible]
  );
  const foldersRef = useRef(folders);
  foldersRef.current = folders;

  const selectedFrame = selected ? findFrame(folders, selected) : undefined;
  const selectedRef = useRef<FrameRef | null>(selected);
  selectedRef.current = selectedFrame ? selected : null;

  const clearSelection = useCallback(() => {
    dragRef.current = null;
    setPreview(null);
    setSelected(null);
  }, []);

  // Drop a selection whose panel was removed (undo, delete, hidden or locked folder)
  useEffect(() => {
    if (selected && !selectedFrame) clearSelection();
  }, [selected, selectedFrame, clearSelection]);

  // Leaving the Frame tool's Edit mode ends the session
  useEffect(
    () =>
      useToolStore.subscribe(() => {
        if (!isFrameEditActive() && (selectedRef.current || dragRef.current)) clearSelection();
      }),
    [clearSelection]
  );

  // Publish the selected panel's style to the tool inspector
  const borderWidth = selectedFrame?.borderWidth;
  const strokeColor = selectedFrame?.strokeColor;
  const fillBackground = selectedFrame?.fillBackground;
  const fillColor = selectedFrame?.fillColor;
  const hasSelection = Boolean(selectedFrame);
  useEffect(() => {
    toolStoreActions.setSelectedFramePanel(
      hasSelection ? { borderWidth: borderWidth ?? 0, strokeColor, fillBackground, fillColor } : null
    );
  }, [hasSelection, borderWidth, strokeColor, fillBackground, fillColor]);
  useEffect(() => () => toolStoreActions.setSelectedFramePanel(null), []);

  const commit = useCallback(
    (updates: FrameFolderFrames[], options: UpdateFrameFoldersOptions) => {
      if (!guardCollabEdit(updates.map((u) => u.folderId))) return;
      flushPendingHistoryTasks?.();
      updateFrameFolders(updates, options);
    },
    [flushPendingHistoryTasks, updateFrameFolders]
  );

  const updateSelectedPanel = useCallback(
    (patch: Partial<SelectedFramePanelStyle>) => {
      const ref = selectedRef.current;
      if (!ref) return;
      const folder = foldersRef.current.find((f) => f.folderId === ref.folderId);
      if (!folder) return;
      const frames = folder.frames.map((f) => (f.id === ref.frameId ? { ...f, ...patch } : f));
      commit([{ folderId: folder.folderId, frames }], {
        historyLabel: t('Change Panel Style'),
        coalesceKey: `frame-style:${ref.frameId}:${Object.keys(patch).sort().join(',')}`,
      });
    },
    [commit]
  );

  const deleteSelectedPanel = useCallback(() => {
    const ref = selectedRef.current;
    if (!ref) return;
    const folder = foldersRef.current.find((f) => f.folderId === ref.folderId);
    if (!folder) return;
    if (folder.frames.length <= 1) {
      showToast?.(t('A frame folder needs at least one panel. Delete the folder instead.'));
      return;
    }
    commit(
      [{ folderId: folder.folderId, frames: folder.frames.filter((f) => f.id !== ref.frameId) }],
      { historyLabel: t('Delete Panel') }
    );
    clearSelection();
  }, [clearSelection, commit, showToast]);

  useEffect(() => {
    interactiveToolBridge.updateSelectedFramePanel = updateSelectedPanel;
    interactiveToolBridge.deleteSelectedFramePanel = deleteSelectedPanel;
    return () => {
      interactiveToolBridge.updateSelectedFramePanel = undefined;
      interactiveToolBridge.deleteSelectedFramePanel = undefined;
    };
  }, [updateSelectedPanel, deleteSelectedPanel]);

  // Delete removes the selected panel, Escape deselects
  useEffect(() => {
    if (!hasSelection) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (
        !isFrameEditActive() ||
        interactiveToolBridge.cancelTextOpening ||
        (target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable))
      ) {
        return;
      }
      if (ev.key === 'Delete' || ev.key === 'Backspace') {
        ev.preventDefault();
        ev.stopPropagation();
        deleteSelectedPanel();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        clearSelection();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [hasSelection, deleteSelectedPanel, clearSelection]);

  const handleFrameEditPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, pt: Point2D): boolean => {
      if (!isFrameEditActive()) return false;
      const zoom = zoomRef.current || 1;
      const current = foldersRef.current;
      const hit = hitTestFrames(current, selectedRef.current, pt, zoom);
      if (!hit) {
        clearSelection();
        return true;
      }
      const ref: FrameRef = { folderId: hit.folderId, frameId: hit.frameId };
      setSelected(ref);
      const { handle } = hit;

      if (handle.kind === 'extend') {
        const delta = computeExtendDelta(current, ref, handle.index, dimensions.width, dimensions.height);
        const result =
          delta > 0
            ? applyFrameEdit(current, ref, { kind: 'edge', index: handle.index, delta, followers: [] })
            : null;
        if (result) commit(result, { historyLabel: t('Extend Panel') });
        return true;
      }

      const frame = findFrame(current, ref);
      if (!frame) return true;
      dragRef.current = {
        ref,
        handle,
        start: pt,
        base: current,
        normal: handle.kind === 'edge' ? edgeOutwardNormal(frame.polygon, handle.index) : null,
        followers:
          handle.kind === 'edge' ? findFollowerEdges(current, ref, handle.index, zoom) : [],
        result: null,
      };
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Pointer capture is best effort
      }
      return true;
    },
    [clearSelection, commit, dimensions.height, dimensions.width, zoomRef]
  );

  const handleFrameEditPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      const drag = dragRef.current;
      if (!drag) return isFrameEditActive();
      const pt = getCanvasCoords(e);
      const dx = pt.x - drag.start.x;
      const dy = pt.y - drag.start.y;
      // Pointer jitter during a click must not move the panel
      if (!drag.result && Math.hypot(dx, dy) * (zoomRef.current || 1) < DRAG_THRESHOLD_PX) {
        return true;
      }
      let op: FrameEditOp;
      if (drag.handle.kind === 'vertex') {
        const base = findFrame(drag.base, drag.ref);
        if (!base) return true;
        const v = base.polygon[drag.handle.index];
        op = { kind: 'vertex', index: drag.handle.index, to: { x: v.x + dx, y: v.y + dy } };
      } else if (drag.handle.kind === 'edge' && drag.normal) {
        op = {
          kind: 'edge',
          index: drag.handle.index,
          delta: dx * drag.normal.x + dy * drag.normal.y,
          followers: drag.followers,
        };
      } else {
        op = { kind: 'translate', dx, dy };
      }
      const result = applyFrameEdit(drag.base, drag.ref, op);
      // An invalid shape keeps the last valid one on screen
      if (result) {
        drag.result = result;
        setPreview(result);
      }
      return true;
    },
    [getCanvasCoords, zoomRef]
  );

  const handleFrameEditPointerUp = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      const drag = dragRef.current;
      if (!drag) return isFrameEditActive();
      dragRef.current = null;
      setPreview(null);
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Pointer capture is best effort
      }
      if (drag.result && e.type !== 'pointercancel') commit(drag.result, { historyLabel: dragLabel(drag.handle) });
      return true;
    },
    [commit]
  );

  // Overlay: selected panel with handles, plus panels reshaped by the drag in progress
  const frameEditOverlay = useMemo<FrameEditOverlay | null>(() => {
    if (!selected || !selectedFrame) return null;
    const previewPolygons: Point2D[][] = [];
    let selectedPolygon = selectedFrame.polygon;
    for (const folder of preview ?? []) {
      for (const frame of folder.frames) {
        const isSelected = folder.folderId === selected.folderId && frame.id === selected.frameId;
        if (isSelected) {
          selectedPolygon = frame.polygon;
        } else if (frame !== findFrame(folders, { folderId: folder.folderId, frameId: frame.id })) {
          previewPolygons.push(frame.polygon);
        }
      }
    }
    return { selectedPolygon, previewPolygons };
  }, [folders, preview, selected, selectedFrame]);

  return {
    frameEditOverlay,
    handleFrameEditPointerDown,
    handleFrameEditPointerMove,
    handleFrameEditPointerUp,
  };
}
