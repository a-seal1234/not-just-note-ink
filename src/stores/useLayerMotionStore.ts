import type { LayerMotion } from '../types/editor';
import { createStore } from './createStore';

/** What the timeline and the canvas share about the movement of a layer while it is being edited. */
interface LayerMotionState {
  /** Layer whose movement is selected: it can be moved, scaled and turned on the canvas */
  selectedLayerId: string | null;
  /** Motion during a drag on the canvas, saved to the timeline on release */
  draft: LayerMotion | null;
  /** Box around what is painted on the selected layer: `null` when empty, `undefined` until known */
  bounds: { x: number; y: number; width: number; height: number } | null | undefined;
}

export const useLayerMotionStore = createStore<LayerMotionState>(() => ({
  selectedLayerId: null,
  draft: null,
  bounds: undefined,
}));

export function selectLayerMotion(layerId: string | null): void {
  if (useLayerMotionStore.getState().selectedLayerId === layerId) return;
  useLayerMotionStore.setState({ selectedLayerId: layerId, draft: null, bounds: undefined });
}
