import { createStore } from './createStore';

type MoveTonePattern = (offsetX: number, offsetY: number, isPreview: boolean) => void;

/** The tone whose dots are being dragged over the canvas. The paint stays where it is. */
interface ToneMoveState {
  layerId: string | null;
  onMove: MoveTonePattern;
}

export const useToneMoveStore = createStore<ToneMoveState>(() => ({
  layerId: null,
  onMove: () => {},
}));

export function stopToneMove(): void {
  useToneMoveStore.reset();
}

export function toggleToneMove(layerId: string, onMove: MoveTonePattern): void {
  if (useToneMoveStore.getState().layerId === layerId) stopToneMove();
  else useToneMoveStore.setState({ layerId, onMove });
}
