import type { AnimationCamera } from '../types/editor';
import { createStore } from './createStore';

/** What the timeline and the canvas share about the animation camera while it is being edited. */
interface AnimationCameraState {
  /** The camera is selected: its frame on the canvas can be dragged */
  isSelected: boolean;
  /** The canvas shows what the camera sees */
  isLookingThrough: boolean;
  /** Camera during a drag on the canvas, saved to the timeline on release */
  draft: AnimationCamera | null;
}

export const useAnimationCameraStore = createStore<AnimationCameraState>(() => ({
  isSelected: false,
  isLookingThrough: false,
  draft: null,
}));
