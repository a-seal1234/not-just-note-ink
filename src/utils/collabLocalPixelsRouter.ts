import type { CollabRole } from '../types/multiplayer';
import { isPixelOnlyVectorLayer, type LayerItem } from '../types/editor';
import type { NativeCollabLocalPixelsEvent } from './nativeEngineBridge';
import { canMutateCanvas } from './collabPermissions';

/** What `routeCollabLocalPixels` needs from the collab hook (kept tiny so it is testable). */
export interface CollabLocalPixelsRouteContext {
  isConnected: () => boolean;
  role: CollabRole;
  activeDocumentId: string | null;
  /** Current local layer list (read after a tree flush). */
  getLayers: () => ReadonlyArray<Pick<LayerItem, 'id' | 'type' | 'hasMask' | 'vectorStrokes'>>;
  /** Layer ids peers already know (the last synced wire tree). */
  getKnownLayerIds: () => ReadonlySet<string>;
  /**
   * Sends any pending layer tree change NOW, before tiles (LAYER_ADD before BINARY_TILE).
   * Layers in `skipTileStreamLayerIds` get their exact tiles from this event, so the flush must
   * not full-stream them as well.
   */
  flushLayerTree: (skipTileStreamLayerIds: string[]) => void;
  streamTiles: (
    layerId: string,
    options: { coords: { tx: number; ty: number }[]; docId: string | null; captureId?: number }
  ) => void;
  sendMask: (layerId: string, docId: string | null) => void;
}

export interface CollabLocalPixelsRouteResult {
  streamedLayerIds: string[];
  maskLayerIds: string[];
}

const NOTHING: CollabLocalPixelsRouteResult = { streamedLayerIds: [], maskLayerIds: [] };

/** Peers draw text and vector strokes themselves. */
function isDrawnByPeers(layer: Pick<LayerItem, 'type' | 'vectorStrokes'> | undefined): boolean {
  return layer?.type === 'text' || (layer?.type === 'vector' && !isPixelOnlyVectorLayer(layer));
}

/**
 * Mirrors one LOCAL non-brush tool mutation (`native-engine://collab-local-pixels`) to peers:
 * exactly the changed / emptied tiles of the Rust CoW capture, plus changed masks.
 *
 * - Ignored when disconnected, for viewers, and for a document that is not the active one.
 * - A target layer peers do not know yet triggers a synchronous tree flush first (announcing it
 *   without a full tile stream: this event carries its exact tiles); a layer still unknown
 *   afterwards has not reached React yet and is skipped, because the tree diff that announces it
 *   later streams all of its tiles.
 * - Text / vector layers are skipped: they reach peers as their own data. A vector layer without
 *   strokes has only pixels and is sent like a raster layer.
 */
export function routeCollabLocalPixels(
  ev: NativeCollabLocalPixelsEvent,
  ctx: CollabLocalPixelsRouteContext
): CollabLocalPixelsRouteResult {
  if (!ctx.isConnected()) return NOTHING;
  if (!canMutateCanvas(ctx.role)) return NOTHING;
  const activeDocId = ctx.activeDocumentId;
  if (ev.docId && activeDocId && ev.docId !== activeDocId) return NOTHING;
  const docId = ev.docId || activeDocId;
  const changedTiles = ev.changedTiles ?? {};
  const maskIds = Array.isArray(ev.changedMaskLayerIds) ? ev.changedMaskLayerIds : [];
  const targets = [...Object.keys(changedTiles), ...maskIds];
  if (targets.length === 0) return NOTHING;

  let known = ctx.getKnownLayerIds();
  if (targets.some((id) => !known.has(id))) {
    // Only layers this function will stream itself (text / vector keep the full stream).
    const exact = Object.keys(changedTiles).filter((id) => {
      return !isDrawnByPeers(ctx.getLayers().find((l) => l.id === id));
    });
    ctx.flushLayerTree(exact);
    known = ctx.getKnownLayerIds();
  }

  const layers = ctx.getLayers();
  const byId = new Map(layers.map((l) => [l.id, l] as const));
  const captureId = typeof ev.collabCaptureId === 'number' ? ev.collabCaptureId : undefined;
  const streamedLayerIds: string[] = [];
  const maskLayerIds: string[] = [];

  for (const [layerId, coords] of Object.entries(changedTiles)) {
    if (!layerId || !Array.isArray(coords) || coords.length === 0) continue;
    if (!known.has(layerId)) continue;
    const layer = byId.get(layerId);
    if (!layer || isDrawnByPeers(layer)) continue;
    ctx.streamTiles(layerId, {
      coords,
      docId,
      ...(captureId !== undefined ? { captureId } : {}),
    });
    streamedLayerIds.push(layerId);
  }
  for (const layerId of maskIds) {
    if (!layerId || !known.has(layerId)) continue;
    if (!byId.get(layerId)?.hasMask) continue;
    ctx.sendMask(layerId, docId);
    maskLayerIds.push(layerId);
  }
  return { streamedLayerIds, maskLayerIds };
}
