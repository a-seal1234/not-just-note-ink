/**
 * Sync the transient GPU vector mesh for a Vector Layer.
 *
 * Called after any vector stroke mutation (commit, erase, undo, redo, load)
 * to keep the engine's runtime mesh in sync with the JS `vectorStrokes` state.
 *
 * The mesh is transient — never persisted to OPFS. The compositor draws it
 * in the layer's z-order slot with a flat-color shader (Phase 2).
 */

import { generateVectorLayerMesh } from './vectorMeshGenerator';
import { updateVectorMesh, clearVectorMesh } from './nativeEngineBridge';
import { webInvoke } from './engineTransport';
import { logVectorMeshSync } from './debugLog';
import type { VectorStroke } from '../types/editor';

/** Parse a hex color to [r, g, b, a] floats (0–1). */
function hexToRgba(hex: string): [number, number, number, number] {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [r, g, b, 1.0];
}

/**
 * Regenerate and upload the vector mesh for a layer.
 *
 * If the layer has no visible strokes, clears the mesh instead.
 * Uses the first stroke's color as the flat fill (multi-color strokes
 * are a future enhancement — the current bake also uses per-stroke color).
 */
export async function syncVectorMesh(
  docId: string,
  layerId: string,
  strokes: VectorStroke[] | undefined
): Promise<void> {
  const visible = (strokes || []).filter((s) => !s.deleted && s.knots.length > 0);
  if (visible.length === 0) {
    logVectorMeshSync('no visible strokes → clear', docId, layerId);
    await clearVectorMesh(docId, layerId).catch((err) => {
      console.warn('[vectorMeshSync] clearVectorMesh failed:', docId, layerId, err);
    });
    // Trigger compositor re-render so a cleared mesh (e.g. Undo of the last
    // vector stroke) does not leave a ghost stroke on screen.
    void webInvoke('native_engine_request_repaint', {});
    return;
  }

  const mesh = generateVectorLayerMesh(visible);
  if (!mesh) {
    logVectorMeshSync('generateVectorLayerMesh returned null → clear', docId, layerId);
    await clearVectorMesh(docId, layerId).catch((err) => {
      console.warn('[vectorMeshSync] clearVectorMesh (empty mesh) failed:', docId, layerId, err);
    });
    void webInvoke('native_engine_request_repaint', {});
    return;
  }

  // Use the first stroke's color as the flat fill
  const color = hexToRgba(visible[0].color === 'none' ? '#000000' : visible[0].color);
  const opacity = visible[0].opacity ?? 1.0;

  logVectorMeshSync('uploading mesh', docId, layerId,
    { verts: mesh.vertices.length / 2, tris: mesh.indices.length / 3, color, opacity });
  await updateVectorMesh(
    docId,
    layerId,
    Array.from(mesh.vertices),
    Array.from(mesh.indices),
    color,
    opacity
  ).catch((err) => {
    console.error('[vectorMeshSync] updateVectorMesh failed:', docId, layerId, err);
  });
  // Trigger compositor re-render so the mesh appears immediately after commit
  void webInvoke('native_engine_request_repaint', {});
  // Fallback: ensure the committed stroke appears even if the first repaint
  // missed (e.g., engine busy with a previous command, or WASM bridge delay).
  setTimeout(() => {
    void webInvoke('native_engine_request_repaint', {});
  }, 150);
}

/**
 * Sync all vector layers in a document (load/reopen, undo/redo).
 * Iterates layers and calls syncVectorMesh for each vector layer.
 */
export async function syncAllVectorMeshes(
  docId: string,
  layers: Array<{ id: string; type: string; vectorStrokes?: VectorStroke[] }>
): Promise<void> {
  const vectorLayers = layers.filter((l) => l.type === 'vector');
  await Promise.all(
    vectorLayers.map((l) => syncVectorMesh(docId, l.id, l.vectorStrokes))
  );
}

/**
 * Clear the vector mesh for a set of deleted layers.
 */
export async function clearVectorMeshesForLayers(
  docId: string,
  layerIds: string[]
): Promise<void> {
  await Promise.all(
    layerIds.map((id) => clearVectorMesh(docId, id).catch((err) => {
      console.warn('[vectorMeshSync] clearVectorMeshesForLayers failed:', docId, id, err);
    }))
  );
  // Trigger compositor re-render so deleted layers' meshes do not linger.
  void webInvoke('native_engine_request_repaint', {});
}