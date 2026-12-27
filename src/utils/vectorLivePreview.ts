/**
 * Shared mutable state for the in-flight vector stroke live preview.
 *
 * The drawing hook pushes points here on every pointermove; the Canvas2D
 * overlay reads via requestAnimationFrame — zero React re-renders during
 * a stroke (goal: no jank from setState per move event).
 */

import type { Point } from '../types/editor';

export interface VectorLivePreviewState {
  /** Active stroke points in document coordinates. Empty when idle. */
  points: Point[];
  /** Stroke color (hex). */
  color: string;
  /** Base brush width in document px. */
  baseWidth: number;
  /** Whether pressure modulates width. */
  usePressure: boolean;
  /** Minimum width factor (0–1) when pressure is on. */
  minSizeFactor: number;
  /** Cap style for the preview outline. */
  capStyle: 'round' | 'square' | 'butt';
  /** Join style for the preview outline. */
  joinStyle: 'round' | 'miter';
  /** Whether a stroke is actively in flight. */
  active: boolean;
  /** Stroke opacity (0–1). */
  opacity: number;
}

const state: VectorLivePreviewState = {
  points: [],
  color: '#000000',
  baseWidth: 10,
  usePressure: true,
  minSizeFactor: 0.1,
  capStyle: 'round',
  joinStyle: 'round',
  active: false,
  opacity: 1.0,
};

/** Reset the preview state (call on pointerdown for a new stroke). */
export function resetVectorLivePreview(): void {
  state.points = [];
  state.active = false;
}

/** Push a point during pointermove (mutates in place — no allocation). */
export function pushVectorLivePoint(pt: Point): void {
  state.points.push(pt);
  state.active = true;
}

/** Update brush settings for the preview (call on pointerdown). */
export function setVectorLiveBrushSettings(settings: {
  color: string;
  baseWidth: number;
  usePressure: boolean;
  minSizeFactor: number;
  capStyle?: 'round' | 'square' | 'butt';
  joinStyle?: 'round' | 'miter';
  opacity?: number;
}): void {
  state.color = settings.color;
  state.baseWidth = settings.baseWidth;
  state.usePressure = settings.usePressure;
  state.minSizeFactor = settings.minSizeFactor;
  if (settings.capStyle) state.capStyle = settings.capStyle;
  if (settings.joinStyle) state.joinStyle = settings.joinStyle;
  if (settings.opacity !== undefined) state.opacity = settings.opacity;
}

/** Clear the preview (call on pointerup after commit). */
export function clearVectorLivePreview(): void {
  state.points = [];
  state.active = false;
}

/** Read the current state (for the rAF render loop). */
export function getVectorLivePreviewState(): Readonly<VectorLivePreviewState> {
  return state;
}