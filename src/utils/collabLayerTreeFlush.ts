import type { LayerItem } from '../types/editor';

/**
 * Synchronous layer-tree flush registry.
 *
 * `useCollabSync` diffs the React layer tree against what peers last received and broadcasts
 * `LAYER_ADD` / `LAYER_UPDATE` / `LAYER_TREE_SYNC`. Normally that runs in a `useEffect` after
 * React commits, which is too late for operations that change the tree AND pixels at once
 * (undo of a layer delete, merges, paste to a new layer): their tiles would reach peers before
 * the layer exists there. Those paths call {@link flushLayerTreeDiffNow} with the next layer
 * list first, so the structural message is on the wire strictly before any `BINARY_TILE` of the
 * affected layers, and the later effect becomes a no-op (no duplicate broadcast).
 */
export interface LayerTreeFlushOptions {
  /**
   * Added layers whose tiles the caller streams itself (exact CoW capture): the flush announces
   * them but does not full-stream their tiles a second time.
   */
  skipTileStreamLayerIds?: Iterable<string>;
  /** Peers make this change themselves: it is recorded, but not sent. */
  isMadeByPeers?: boolean;
}

export interface LayerTreeFlushResult {
  /** A structural / property message went out. */
  sent: boolean;
  /** Layers the flush announced as new to peers. */
  addedLayerIds: string[];
  /** Added layers whose full tile set the flush streamed. */
  streamedLayerIds: string[];
}

export type LayerTreeFlusher = (
  nextLayers: LayerItem[],
  options?: LayerTreeFlushOptions
) => LayerTreeFlushResult;

const EMPTY_RESULT: LayerTreeFlushResult = Object.freeze({
  sent: false,
  addedLayerIds: [],
  streamedLayerIds: [],
}) as LayerTreeFlushResult;

let activeFlusher: LayerTreeFlusher | null = null;

/** Installs the flusher of the mounted collab hook; returns the uninstaller. */
export function registerLayerTreeFlusher(flusher: LayerTreeFlusher): () => void {
  activeFlusher = flusher;
  return () => {
    if (activeFlusher === flusher) activeFlusher = null;
  };
}

/**
 * Broadcasts the diff between `nextLayers` and the last tree peers received, synchronously.
 * No-op outside a collaboration session (or before the collab hook mounted).
 */
export function flushLayerTreeDiffNow(
  nextLayers: LayerItem[],
  options?: LayerTreeFlushOptions
): LayerTreeFlushResult {
  if (!activeFlusher) return EMPTY_RESULT;
  return activeFlusher(nextLayers, options);
}
