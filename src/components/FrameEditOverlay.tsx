import React from 'react';
import type { Point2D } from '../types/editor';
import {
  FRAME_EXTEND_SIZE_PX,
  FRAME_HANDLE_SIZE_PX,
  edgeOutwardNormal,
  extendHandleCenter,
  type FrameEditOverlay as FrameEditOverlayData,
} from '../utils/frameEditGeometry';

export interface FrameEditOverlayProps {
  overlay: FrameEditOverlayData;
  width: number;
  height: number;
  zoom: number;
}

const ACCENT = '#00bcd4';
const EXTEND_FILL = '#f5c400';

function toPoints(polygon: Point2D[]): string {
  return polygon.map((p) => `${p.x},${p.y}`).join(' ');
}

/** Outward-pointing triangle for the extend handle of edge i. */
function extendTriangle(polygon: Point2D[], index: number, zoom: number): string {
  const c = extendHandleCenter(polygon, index, zoom);
  const n = edgeOutwardNormal(polygon, index);
  const s = FRAME_EXTEND_SIZE_PX / zoom;
  const u = { x: -n.y, y: n.x };
  const tip = { x: c.x + n.x * s, y: c.y + n.y * s };
  const back = { x: c.x - n.x * s * 0.6, y: c.y - n.y * s * 0.6 };
  return toPoints([
    tip,
    { x: back.x + u.x * s * 0.8, y: back.y + u.y * s * 0.8 },
    { x: back.x - u.x * s * 0.8, y: back.y - u.y * s * 0.8 },
  ]);
}

/** Selected panel outline with corner handles and extend triangles (Frame tool, Edit mode). */
export const FrameEditOverlay: React.FC<FrameEditOverlayProps> = React.memo(
  ({ overlay, width, height, zoom }) => {
    const z = zoom || 1;
    const poly = overlay.selectedPolygon;
    const handle = FRAME_HANDLE_SIZE_PX / z;
    return (
      <svg
        data-testid="frame-edit-overlay-svg"
        className="absolute inset-0 w-full h-full overflow-visible pointer-events-none z-35"
        viewBox={`0 0 ${width} ${height}`}
      >
        {overlay.previewPolygons.map((p, i) => (
          <polygon
            key={i}
            points={toPoints(p)}
            fill="none"
            stroke={ACCENT}
            strokeWidth={1.5 / z}
            strokeDasharray={`${6 / z},${4 / z}`}
          />
        ))}
        {poly && (
          <>
            <polygon
              points={toPoints(poly)}
              fill="rgba(0, 188, 212, 0.06)"
              stroke={ACCENT}
              strokeWidth={2 / z}
            />
            {poly.map((_, i) => (
              <polygon
                key={`x${i}`}
                data-testid="frame-extend-handle"
                points={extendTriangle(poly, i, z)}
                fill={EXTEND_FILL}
                stroke="#5c4a00"
                strokeWidth={1 / z}
              />
            ))}
            {poly.map((p, i) => (
              <rect
                key={`v${i}`}
                x={p.x - handle / 2}
                y={p.y - handle / 2}
                width={handle}
                height={handle}
                fill="#ffffff"
                stroke={ACCENT}
                strokeWidth={1.5 / z}
              />
            ))}
          </>
        )}
      </svg>
    );
  }
);
FrameEditOverlay.displayName = 'FrameEditOverlay';
