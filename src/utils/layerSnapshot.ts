import type { LayerItem } from '../types/editor';

/**
 * Adds one layer of an engine snapshot to a list that may have changed since the snapshot. It goes
 * above the layer it is above in the snapshot, or above the next one that is still in its folder.
 */
export function insertLayerFromSnapshot(
  layers: LayerItem[],
  snapshot: LayerItem[],
  layerId: string
): LayerItem[] {
  const index = snapshot.findIndex((l) => l.id === layerId);
  if (index < 0 || layers.some((l) => l.id === layerId)) return layers;
  const added = snapshot[index];
  const folder = added.parentId ? layers.findIndex((l) => l.id === added.parentId) : -1;
  const parentId = folder >= 0 ? added.parentId : null;
  const siblings = new Map<string, number>();
  layers.forEach((l, i) => {
    if ((l.parentId ?? null) === parentId) siblings.set(l.id, i);
  });
  const below = snapshot.slice(index + 1).find((l) => siblings.has(l.id));
  const at = below ? siblings.get(below.id)! : folder >= 0 ? folder + 1 : layers.length;
  return [...layers.slice(0, at), { ...added, parentId }, ...layers.slice(at)];
}
