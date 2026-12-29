import React, { useEffect, useRef, useState } from 'react';
import {
  ROTATE_CURSOR_CSS,
  type CameraTransformState,
  type CanvasNavigationHandle,
} from '../hooks/useCanvasNavigation';
import type { CanvasDimensions } from '../types/editor';
import { getRotatedResizeCursor } from '../utils/canvasResizeCrop';
import { screenToCanvas } from '../utils/canvasUtils';
import { isNavigationPointerDown } from './CanvasResizeOverlay';

/** All in screen px */
const HANDLE_SIZE = 10;
const HANDLE_HIT_RADIUS = 14;
const PIVOT_HIT_RADIUS = 9;
const ROTATE_HANDLE_DISTANCE = 28;
const DRAG_THRESHOLD = 3;
const ROTATION_SNAP_DEG = 15;

type Point = { x: number; y: number };
export type FrameDragMode = 'move' | 'scale' | 'rotate' | 'pivot';

/** A turned rectangle on the canvas that can be moved, scaled and turned around a point. */
export interface TransformFrame {
  /** Point it turns and grows around */
  x: number;
  y: number;
  /** Degrees clockwise */
  rotation: number;
  /** Sides, measured from that point along the turned rectangle */
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** The point has a handle of its own */
  hasPivotHandle?: boolean;
}

/** How a drag changes a frame. */
export interface FrameChange {
  dx: number;
  dy: number;
  /** Growth, 1 for none */
  factor: number;
  rotation: number;
}

const toRad = (deg: number) => (deg * Math.PI) / 180;

/** Canvas point as seen from the pivot, along the sides of the frame */
function toFrame(point: Point, frame: TransformFrame): Point {
  const dx = point.x - frame.x;
  const dy = point.y - frame.y;
  const cos = Math.cos(toRad(frame.rotation));
  const sin = Math.sin(toRad(frame.rotation));
  return { x: dx * cos + dy * sin, y: dy * cos - dx * sin };
}

function toCanvasPoint(x: number, y: number, frame: TransformFrame): Point {
  const cos = Math.cos(toRad(frame.rotation));
  const sin = Math.sin(toRad(frame.rotation));
  return { x: frame.x + x * cos - y * sin, y: frame.y + x * sin + y * cos };
}

/** What a drag that starts on this canvas point does, `null` outside the frame. */
export function hitTestFrame(
  frame: TransformFrame,
  point: Point,
  viewZoom: number
): FrameDragMode | null {
  const { left, top, right, bottom } = frame;
  const p = toFrame(point, frame);
  const isNear = (x: number, y: number, radius: number) =>
    Math.hypot(p.x - x, p.y - y) * viewZoom <= radius;
  const centerX = (left + right) / 2;
  const centerY = (top + bottom) / 2;
  if (isNear(centerX, top - ROTATE_HANDLE_DISTANCE / viewZoom, HANDLE_HIT_RADIUS)) return 'rotate';
  // A small frame keeps some room in the middle to move it
  const size = Math.min(right - left, bottom - top) * viewZoom;
  const cornerRadius = Math.max(HANDLE_SIZE / 2, Math.min(HANDLE_HIT_RADIUS, size * 0.35));
  const isOnCorner = isNear(p.x < centerX ? left : right, p.y < centerY ? top : bottom, cornerRadius);
  const isOnPivot =
    frame.hasPivotHandle &&
    isNear(0, 0, Math.max(HANDLE_SIZE / 2, Math.min(PIVOT_HIT_RADIUS, size * 0.2)));
  if (isOnPivot) return 'pivot';
  if (isOnCorner) return 'scale';
  return p.x >= left && p.x <= right && p.y >= top && p.y <= bottom ? 'move' : null;
}

/** Change of the frame after dragging from `from` to `to`, both on the canvas. */
export function dragFrame(
  frame: TransformFrame,
  mode: FrameDragMode,
  from: Point,
  to: Point,
  constrain: boolean
): FrameChange {
  const change: FrameChange = { dx: 0, dy: 0, factor: 1, rotation: frame.rotation };
  if (mode === 'move' || mode === 'pivot') {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const isAcross = Math.abs(dx) > Math.abs(dy);
    return { ...change, dx: constrain && !isAcross ? 0 : dx, dy: constrain && isAcross ? 0 : dy };
  }
  if (mode === 'scale') {
    const distance = (p: Point) => Math.max(1e-3, Math.hypot(p.x - frame.x, p.y - frame.y));
    return { ...change, factor: distance(to) / distance(from) };
  }
  const angle = (p: Point) => (Math.atan2(p.y - frame.y, p.x - frame.x) * 180) / Math.PI;
  // The shorter way round; full turns are typed in as a number
  const turn = ((((angle(to) - angle(from)) % 360) + 540) % 360) - 180;
  const rotation = frame.rotation + turn;
  return {
    ...change,
    rotation: constrain ? Math.round(rotation / ROTATION_SNAP_DEG) * ROTATION_SNAP_DEG : rotation,
  };
}

interface FrameOutlineProps {
  frame: TransformFrame;
  dimensions: CanvasDimensions;
  /** Zoom of the canvas view */
  zoom: number;
  hasHandles: boolean;
  /** Darkens the canvas around the frame */
  dimsOutside?: boolean;
  testId: string;
}

/** The frame with its handles, drawn in canvas coordinates. */
export const FrameOutline: React.FC<FrameOutlineProps> = ({
  frame,
  dimensions,
  zoom,
  hasHandles,
  dimsOutside,
  testId,
}) => {
  const { left, top, right, bottom } = frame;
  const corners = [
    toCanvasPoint(left, top, frame),
    toCanvasPoint(right, top, frame),
    toCanvasPoint(right, bottom, frame),
    toCanvasPoint(left, bottom, frame),
  ];
  const outline = `M${corners.map((p) => `${p.x} ${p.y}`).join('L')}Z`;
  const canvas = `M0 0H${dimensions.width}V${dimensions.height}H0Z`;
  const px = 1 / Math.max(0.01, zoom);
  const topCenter = toCanvasPoint((left + right) / 2, top, frame);
  const handle = toCanvasPoint((left + right) / 2, top - ROTATE_HANDLE_DISTANCE * px, frame);

  return (
    <svg
      data-testid={testId}
      width={dimensions.width}
      height={dimensions.height}
      viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
      className="absolute inset-0 pointer-events-none overflow-visible"
    >
      {dimsOutside && (
        <path d={`${canvas}${outline}`} fillRule="evenodd" fill="#000" fillOpacity={0.4} />
      )}
      <path d={outline} fill="none" stroke="#000" strokeOpacity="0.5" strokeWidth={3 * px} />
      <path d={outline} fill="none" stroke="var(--ui-accent)" strokeWidth={1.5 * px} />
      {hasHandles && (
        <g fill="var(--ui-accent)" stroke="#fff" strokeWidth={1.5 * px}>
          <line
            x1={topCenter.x}
            y1={topCenter.y}
            x2={handle.x}
            y2={handle.y}
            stroke="var(--ui-accent)"
          />
          <circle cx={handle.x} cy={handle.y} r={5.5 * px} />
          {corners.map((p, i) => (
            <rect
              key={i}
              x={p.x - (HANDLE_SIZE / 2) * px}
              y={p.y - (HANDLE_SIZE / 2) * px}
              width={HANDLE_SIZE * px}
              height={HANDLE_SIZE * px}
              transform={`rotate(${frame.rotation} ${p.x} ${p.y})`}
            />
          ))}
          {frame.hasPivotHandle && (
            <>
              <circle cx={frame.x} cy={frame.y} r={7.5 * px} fill="#000" fillOpacity={0.5} stroke="none" />
              <circle
                cx={frame.x}
                cy={frame.y}
                r={6 * px}
                fill="#fff"
                stroke="var(--ui-accent)"
                strokeWidth={2 * px}
              />
              <circle cx={frame.x} cy={frame.y} r={2 * px} stroke="none" />
            </>
          )}
        </g>
      )}
    </svg>
  );
};

interface FrameBackdropProps {
  frame: TransformFrame;
  isLocked: boolean;
  dimensions: CanvasDimensions;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  view: CameraTransformState;
  navigation?: CanvasNavigationHandle;
  isNavigationActive: boolean;
  testId: string;
  /**
   * Called while dragging with the change since the start. It stays the function of the render in
   * which the drag started, so what it closes over is the state before the drag.
   */
  onDrag: (mode: FrameDragMode, change: FrameChange) => void;
  onDragEnd: (save: boolean) => void;
  /** Where on the canvas, in canvas pixels */
  onClickOutside: (point: Point) => void;
  /** A press inside of the frame that didn't become a drag */
  onClickInside?: (point: Point) => void;
}

/**
 * Takes the pointer while a frame is edited: drag inside to move it, a corner to scale, the handle
 * above it to rotate. A click next to the frame ends the editing.
 */
export const FrameBackdrop: React.FC<FrameBackdropProps> = ({
  frame,
  isLocked,
  dimensions,
  viewportRef,
  view,
  navigation,
  isNavigationActive,
  testId,
  onDrag,
  onDragEnd,
  onClickOutside,
  onClickInside,
}) => {
  const [cursor, setCursor] = useState('default');
  const endDragRef = useRef<(() => void) | null>(null);
  const onDragEndRef = useRef(onDragEnd);
  onDragEndRef.current = onDragEnd;

  useEffect(() => () => endDragRef.current?.(), []);

  if (isNavigationActive) return null;

  const getView = () => navigation?.getCameraState() ?? view;
  const toCanvas = (e: { clientX: number; clientY: number }) => {
    const { pan, zoom, rotation, flipX, flipY } = getView();
    const rect = viewportRef.current?.getBoundingClientRect() ?? new DOMRect();
    return screenToCanvas(
      e.clientX, e.clientY, rect, pan, zoom, rotation, dimensions, flipX, flipY
    );
  };

  const updateCursor = (e: React.PointerEvent) => {
    if (endDragRef.current || isLocked) return;
    const point = toCanvas(e);
    const { zoom, rotation, flipX, flipY } = getView();
    const mode = hitTestFrame(frame, point, zoom);
    if (mode === 'scale') {
      const p = toFrame(point, frame);
      const isRight = p.x > (frame.left + frame.right) / 2;
      const isBottom = p.y > (frame.top + frame.bottom) / 2;
      const turn = flipX === flipY ? frame.rotation : -frame.rotation;
      const corner = isRight === isBottom ? 'se' : 'ne';
      setCursor(getRotatedResizeCursor(corner, rotation + turn, flipX, flipY));
    } else if (mode === 'rotate') {
      setCursor(ROTATE_CURSOR_CSS);
    } else {
      setCursor(mode === 'move' ? 'move' : mode === 'pivot' ? 'crosshair' : 'default');
    }
  };

  const startDrag = (e: React.PointerEvent) => {
    if (isNavigationPointerDown(e, isNavigationActive)) return;
    e.preventDefault();
    e.stopPropagation();
    if (isLocked) return;
    endDragRef.current?.();
    const from = toCanvas(e);
    const mode = hitTestFrame(frame, from, getView().zoom);
    if (!mode) {
      onClickOutside(from);
      return;
    }

    const { clientX, clientY, pointerId } = e;
    let isDragging = false;
    let { rotation } = frame;
    const finish = (save: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      endDragRef.current = null;
      onDragEndRef.current(save);
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (!isDragging) {
        if (Math.hypot(ev.clientX - clientX, ev.clientY - clientY) < DRAG_THRESHOLD) return;
        isDragging = true;
      }
      const change = dragFrame(frame, mode, from, toCanvas(ev), ev.shiftKey);
      if (mode === 'rotate' && !ev.shiftKey) {
        // Go on past half a turn instead of jumping to the other side
        change.rotation += Math.round((rotation - change.rotation) / 360) * 360;
      }
      rotation = change.rotation;
      onDrag(mode, change);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      finish(true);
      if (!isDragging && mode === 'move') onClickInside?.(from);
    };
    const onCancel = () => finish(false);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };
    endDragRef.current = onCancel;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  };

  return (
    <div
      data-testid={testId}
      onPointerDown={startDrag}
      onPointerMove={updateCursor}
      style={{ cursor }}
      className="absolute inset-0 z-[18] touch-none"
    />
  );
};
