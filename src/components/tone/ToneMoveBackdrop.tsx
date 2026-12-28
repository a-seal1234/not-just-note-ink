import React, { useEffect, useRef } from 'react';
import type { CameraTransformState, CanvasNavigationHandle } from '../../hooks/useCanvasNavigation';
import type { CanvasDimensions, LayerItem } from '../../types/editor';
import { stopToneMove, useToneMoveStore } from '../../stores/useToneMoveStore';
import { screenToCanvas } from '../../utils/canvasUtils';
import { isNavigationPointerDown } from '../CanvasResizeOverlay';

interface ToneMoveBackdropProps {
  layers: LayerItem[];
  activeLayerId: string | null;
  dimensions: CanvasDimensions;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  view: CameraTransformState;
  navigation?: CanvasNavigationHandle;
  isNavigationActive: boolean;
}

/**
 * Takes the pointer to drag the dots of a tone, in whole pixels of the canvas. Shift keeps to one
 * axis. Escape takes a drag back, and without a drag it ends the moving.
 */
export const ToneMoveBackdrop: React.FC<ToneMoveBackdropProps> = ({
  layers,
  activeLayerId,
  dimensions,
  viewportRef,
  view,
  navigation,
  isNavigationActive,
}) => {
  const movedId = useToneMoveStore((s) => s.layerId);
  const layer = layers.find((l) => l.id === movedId);
  const isMoving = Boolean(layer?.toneEnabled && !layer.locked && movedId === activeLayerId);
  const cancelDragRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (movedId && !isMoving) stopToneMove();
  }, [movedId, isMoving]);

  useEffect(() => {
    if (!isMoving) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (cancelDragRef.current) cancelDragRef.current();
      else stopToneMove();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      cancelDragRef.current?.();
    };
  }, [isMoving]);

  if (!isMoving || !layer || isNavigationActive) return null;

  const startDrag = (e: React.PointerEvent) => {
    if (isNavigationPointerDown(e, isNavigationActive)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.button !== 0) return;
    cancelDragRef.current?.();

    const { onMove } = useToneMoveStore.getState();
    const toCanvas = (ev: { clientX: number; clientY: number }) => {
      const { pan, zoom, rotation, flipX, flipY } = navigation?.getCameraState() ?? view;
      const rect = viewportRef.current?.getBoundingClientRect() ?? new DOMRect();
      return screenToCanvas(
        ev.clientX, ev.clientY, rect, pan, zoom, rotation, dimensions, flipX, flipY
      );
    };
    const from = toCanvas(e);
    const { pointerId } = e;
    const start = { x: layer.toneOffsetX ?? 0, y: layer.toneOffsetY ?? 0 };
    let now = start;
    const finish = (save: boolean) => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      cancelDragRef.current = null;
      if (now.x === start.x && now.y === start.y) return;
      // Undo has to lead back to where the drag started
      onMove(start.x, start.y, true);
      if (save) onMove(now.x, now.y, false);
    };
    const onPointerMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const to = toCanvas(ev);
      let dx = Math.round(to.x - from.x);
      let dy = Math.round(to.y - from.y);
      if (ev.shiftKey && Math.abs(dx) > Math.abs(dy)) dy = 0;
      else if (ev.shiftKey) dx = 0;
      // The offset says which place of the pattern is in the corner of the canvas
      const next = { x: start.x - dx, y: start.y - dy };
      if (next.x === now.x && next.y === now.y) return;
      now = next;
      onMove(now.x, now.y, true);
    };
    const onPointerUp = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) finish(true);
    };
    const onPointerCancel = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) finish(false);
    };
    cancelDragRef.current = () => finish(false);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
  };

  return (
    <div
      data-testid="tone-move-backdrop"
      onPointerDown={startDrag}
      className="absolute inset-0 z-[18] touch-none cursor-move"
    />
  );
};
