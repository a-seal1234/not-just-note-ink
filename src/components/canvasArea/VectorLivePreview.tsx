import React, { useRef, useEffect, useCallback } from 'react';
import {
  getVectorLivePreviewState,
} from '../../utils/vectorLivePreview';
import {
  sanitizeStrokePoints,
  catmullRomResample,
  buildStrokeOutline,
  type VectorGeometryPoint,
} from '../../utils/vectorStrokeGeometry';
import type { CanvasDimensions } from '../../types/editor';

export interface VectorLivePreviewProps {
  dimensions: CanvasDimensions;
  zoom: number;
  pan: { x: number; y: number };
  rotation: number;
  flipX: boolean;
  flipY: boolean;
}

/**
 * DPR-scaled Canvas2D overlay for the in-flight vector stroke preview.
 *
 * Reads from the shared mutable `vectorLivePreview` state (pushed on
 * every pointermove) and renders via requestAnimationFrame — zero React
 * re-renders during a stroke. The outline geometry is built with the SAME
 * `vectorStrokeGeometry` pipeline as the committed bake, so the preview
 * matches the final rendered stroke exactly.
 */
export const VectorLivePreview: React.FC<VectorLivePreviewProps> = ({
  dimensions,
  zoom,
  pan,
  rotation,
  flipX,
  flipY,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);

  const render = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const state = getVectorLivePreviewState();
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;

    // Size the canvas to the viewport × DPR
    const parent = canvas.parentElement;
    const vpW = parent?.clientWidth ?? 0;
    const vpH = parent?.clientHeight ?? 0;
    if (vpW === 0 || vpH === 0) return;

    const targetW = Math.round(vpW * dpr);
    const targetH = Math.round(vpH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.scale(dpr, dpr);

    if (!state.active || state.points.length === 0) {
      rafRef.current = requestAnimationFrame(render);
      return;
    }

    // Build geometry points from live stroke points (document coords)
    const rawPoints = state.points.map((p) => ({
      x: p.x,
      y: p.y,
      width: p.width ?? state.baseWidth,
    }));
    const center: VectorGeometryPoint[] = sanitizeStrokePoints(rawPoints);
    if (center.length === 0) {
      rafRef.current = requestAnimationFrame(render);
      return;
    }

    // Catmull-Rom resample for smooth curves (same as the bake pipeline)
    const resampled = center.length >= 2 ? catmullRomResample(center) : center;

    // Build the filled outline
    const outline = buildStrokeOutline(resampled, {
      capStyle: state.capStyle,
      joinStyle: state.joinStyle,
    });
    if (!outline || outline.length < 3) {
      rafRef.current = requestAnimationFrame(render);
      return;
    }

    // Camera transform: document → screen (f64 precision)
    const cx = dimensions.width / 2;
    const cy = dimensions.height / 2;
    const rad = (rotation * Math.PI) / 180;
    const cosR = Math.cos(rad);
    const sinR = Math.sin(rad);
    const sx = (flipX ? -1 : 1) * zoom;
    const sy = (flipY ? -1 : 1) * zoom;

    ctx.beginPath();
    for (let i = 0; i < outline.length; i++) {
      const dx = outline[i].x - cx;
      const dy = outline[i].y - cy;
      // Apply flip, scale, rotation, pan
      const fx = dx * sx;
      const fy = dy * sy;
      const rx = fx * cosR - fy * sinR;
      const ry = fx * sinR + fy * cosR;
      const screenX = pan.x + rx;
      const screenY = pan.y + ry;
      if (i === 0) {
        ctx.moveTo(screenX, screenY);
      } else {
        ctx.lineTo(screenX, screenY);
      }
    }
    ctx.closePath();
    ctx.fillStyle = state.color;
    ctx.globalAlpha = state.opacity ?? 1.0;
    ctx.fill();

    rafRef.current = requestAnimationFrame(render);
  }, [dimensions, zoom, pan, rotation, flipX, flipY]);

  useEffect(() => {
    rafRef.current = requestAnimationFrame(render);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, [render]);

  return (
    <canvas
      ref={canvasRef}
      className="absolute inset-0 pointer-events-none z-20"
      style={{ width: '100%', height: '100%' }}
      aria-hidden="true"
    />
  );
};