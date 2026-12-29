/**
 * Phase 2 Hard Cutover: Rust owns vector mesh tessellation & GPU upload.
 *
 * Bug #3 fix: Only send NEW strokes (not already ALL strokes), and handle
 * empty layer case by clearing Rust/GPU state.
 */

import { vectorAddStrokes, vectorExportLayer, vectorDeleteStroke } from './nativeEngineBridge';
import type { LayerItem, VectorStroke } from '../types/editor';

/** Track which vecNums have already been synced to Rust per layer. */
const syncedVecNums = new Map<string, Set<number>>();

export async function syncVectorMesh(
  docId: string,
  layerId: string,
  strokes: VectorStroke[] | undefined
): Promise<void> {
  if (!docId || !layerId) return;

  const layerKey = `${docId}:${layerId}`;
  const currentStrokes = strokes || [];

  // If layer is empty, clear all synced vecNums
  if (currentStrokes.length === 0) {
    syncedVecNums.delete(layerKey);
    // Clear Rust state for this layer
    const state = await vectorExportLayer(docId, layerId).catch(() => null);
    if (state) {
      await Promise.all(
        state.order.map((vecNum: number) => vectorDeleteStroke({ docId, layerId, vecNum }).catch(() => {}))
      );
    }
    return;
  }

  // Find new strokes that haven't been synced yet
  const synced = syncedVecNums.get(layerKey) || new Set<number>();
  const newStrokes = currentStrokes.filter((s) => {
    // Use vecNum if non-zero, otherwise use a hash-based fallback
    const key = s.vecNum !== 0 ? s.vecNum : hashStroke(s);
    return !synced.has(key);
  });

  if (newStrokes.length === 0) return;

  // Mark new strokes as synced
  for (const s of newStrokes) {
    const key = s.vecNum !== 0 ? s.vecNum : hashStroke(s);
    synced.add(key);
  }
  syncedVecNums.set(layerKey, synced);

  // Send only new strokes to Rust
  await vectorAddStrokes({
    docId,
    layerId,
    strokes: newStrokes.filter((s) => s.knots.length > 0),
  });
}

/** Simple hash for strokes without vecNum (fallback dedup key). */
function hashStroke(s: VectorStroke): number {
  let hash = 0;
  const str = `${s.color}:${s.baseWidth}:${s.opacity}:${s.knots.length}`;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash);
}

export async function syncAllVectorMeshes(docId: string, layers: LayerItem[]): Promise<void> {
  if (!docId) return;
  const vectorLayers = layers.filter((l) => l.type === 'vector' && l.vectorStrokes?.length);
  await Promise.all(vectorLayers.map((l) => syncVectorMesh(docId, l.id, l.vectorStrokes)));
}

export async function clearVectorMeshesForLayers(
  docId: string,
  layerIds: string[]
): Promise<void> {
  if (!docId || layerIds.length === 0) return;
  await Promise.all(
    layerIds.map(async (layerId) => {
      // Clear synced tracking
      const layerKey = `${docId}:${layerId}`;
      syncedVecNums.delete(layerKey);

      const state = await vectorExportLayer(docId, layerId).catch(() => null);
      if (!state) return;
      await Promise.all(
        state.order.map((vecNum: number) => vectorDeleteStroke({ docId, layerId, vecNum }).catch(() => {}))
      );
    })
  );
}