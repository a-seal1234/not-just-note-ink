import {
  ComicFrame,
  LayerItem,
  LayerTreeDelta,
  LiquifyTarget,
  isFolderLikeLayer,
} from '../../types/editor';
import { t } from '../../i18n';

/**
 * The engine names the first two layers of a new canvas in English. Shows those two in the UI
 * language and every other name exactly as the artist typed it.
 */
export function displayLayerName(name: string): string {
  if (name === 'Layer 1') return t('Layer {n}', { n: 1 });
  if (name === 'Background') return t('Background');
  return name;
}

export function isBackgroundLayerId(id: string): boolean {
  return id === 'layer-bg' || id.startsWith('layer-bg');
}

// Helper to generate the next collaborative layer name (e.g. "Artist 1", "Artist 2", "Alex 1")
export function getNextCollabLayerName(username: string, layers: LayerItem[]): string {
  const cleanName = (username || 'User').trim();
  let maxNum = 0;
  const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`^${escaped}\\s*(\\d*)$`, 'i');

  layers.forEach((l) => {
    const match = l.name.match(regex);
    if (match) {
      const num = match[1] ? parseInt(match[1], 10) : 1;
      if (!isNaN(num) && num > maxNum) {
        maxNum = num;
      }
    }
  });

  return `${cleanName} ${maxNum + 1}`;
}

// Pure selection computation for single, Shift (range), and Ctrl/Cmd (toggle) clicks
export function computeLayerSelection(
  layers: LayerItem[],
  currentSelectedIds: string[],
  activeId: string,
  pivotId: string | null,
  targetId: string,
  isShift: boolean,
  isCtrl: boolean
): { nextSelectedIds: string[]; nextActiveId: string; nextPivotId: string } {
  const targetIndex = layers.findIndex((l) => l.id === targetId);
  if (targetIndex === -1) {
    return {
      nextSelectedIds: currentSelectedIds,
      nextActiveId: activeId,
      nextPivotId: pivotId || activeId,
    };
  }

  if (isShift) {
    const effectivePivot = pivotId || activeId || targetId;
    const pivotIndex = layers.findIndex((l) => l.id === effectivePivot);
    const safePivotIdx = pivotIndex >= 0 ? pivotIndex : targetIndex;
    const start = Math.min(safePivotIdx, targetIndex);
    const end = Math.max(safePivotIdx, targetIndex);
    const rangeIds = layers.slice(start, end + 1).map((l) => l.id);

    if (isCtrl) {
      return {
        nextSelectedIds: Array.from(new Set([...currentSelectedIds, ...rangeIds])),
        nextActiveId: targetId,
        nextPivotId: effectivePivot,
      };
    } else {
      return {
        nextSelectedIds: rangeIds,
        nextActiveId: targetId,
        nextPivotId: effectivePivot,
      };
    }
  } else if (isCtrl) {
    const exists = currentSelectedIds.includes(targetId);
    if (exists) {
      const next = currentSelectedIds.filter((item) => item !== targetId);
      const nextActive = activeId === targetId && next.length > 0 ? next[next.length - 1] : activeId;
      return {
        nextSelectedIds: next,
        nextActiveId: nextActive,
        nextPivotId: targetId,
      };
    } else {
      return {
        nextSelectedIds: [...currentSelectedIds, targetId],
        nextActiveId: targetId,
        nextPivotId: targetId,
      };
    }
  } else {
    return {
      nextSelectedIds: [targetId],
      nextActiveId: targetId,
      nextPivotId: targetId,
    };
  }
}

export function isLayerEffectivelyLocked(
  layers: ReadonlyArray<Pick<LayerItem, 'id' | 'parentId' | 'locked'>>,
  layerId: string | null | undefined
): boolean {
  if (!layerId) return false;
  const byId = new Map(layers.map((l) => [l.id, l] as const));
  let cur = byId.get(layerId);
  let depth = 0;
  while (cur && depth < 64) {
    if (cur.locked) return true;
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    depth++;
  }
  return false;
}

export function hasLockedDescendant(
  layers: ReadonlyArray<LayerItem>,
  folderId: string | null | undefined
): boolean {
  if (!folderId) return false;
  const target = layers.find((l) => l.id === folderId);
  if (!isFolderLikeLayer(target)) return false;
  const byId = new Map(layers.map((l) => [l.id, l] as const));
  for (const descId of getFolderDescendantIds(layers as LayerItem[], folderId)) {
    if (byId.get(descId)?.locked) return true;
  }
  return false;
}

export function isLayerProtectedFromDelete(
  layers: ReadonlyArray<LayerItem>,
  layerId: string | null | undefined
): boolean {
  if (!layerId) return false;
  return isLayerEffectivelyLocked(layers, layerId) || hasLockedDescendant(layers, layerId);
}

export type DeleteLockReason = 'group' | 'layer';

export function hasLockedAncestor(
  layers: ReadonlyArray<Pick<LayerItem, 'id' | 'parentId' | 'locked'>>,
  layerId: string | null | undefined
): boolean {
  if (!layerId) return false;
  const byId = new Map(layers.map((l) => [l.id, l] as const));
  let parentId = byId.get(layerId)?.parentId ?? null;
  let depth = 0;
  while (parentId && depth < 64) {
    const parent = byId.get(parentId);
    if (!parent) break;
    if (parent.locked) return true;
    parentId = parent.parentId ?? null;
    depth++;
  }
  return false;
}

export function getEffectiveLockReason(
  layers: ReadonlyArray<Pick<LayerItem, 'id' | 'parentId' | 'locked' | 'type'>>,
  layerId: string | null | undefined
): DeleteLockReason | null {
  if (!layerId) return null;
  const byId = new Map(layers.map((l) => [l.id, l] as const));
  const target = byId.get(layerId);
  if (!target) return null;
  if (hasLockedAncestor(layers, layerId) || (isFolderLikeLayer(target) && target.locked)) {
    return 'group';
  }
  return target.locked ? 'layer' : null;
}

export function getDeleteLockReason(
  layers: ReadonlyArray<LayerItem>,
  selectedIds: ReadonlyArray<string>,
  activeId?: string | null
): DeleteLockReason | null {
  const targets = selectedIds.length > 0 ? selectedIds : activeId ? [activeId] : [];
  if (targets.length === 0) return null;

  const byId = new Map(layers.map((l) => [l.id, l] as const));
  let blockedByLayer = false;

  for (const id of targets) {
    const target = byId.get(id);
    if (!target) continue;

    // Inside a locked group, target itself is a locked group, or target is a locked layer
    const effectiveReason = getEffectiveLockReason(layers, id);
    if (effectiveReason === 'group') return 'group';
    if (effectiveReason === 'layer') {
      blockedByLayer = true;
      continue;
    }

    // Unlocked group containing locked descendants
    if (isFolderLikeLayer(target)) {
      for (const descId of getFolderDescendantIds(layers as LayerItem[], id)) {
        const desc = byId.get(descId);
        if (!desc?.locked) continue;
        if (isFolderLikeLayer(desc)) return 'group';
        blockedByLayer = true;
      }
    }
  }

  return blockedByLayer ? 'layer' : null;
}

export function areDeleteTargetsBlockedByLock(
  layers: ReadonlyArray<LayerItem>,
  selectedIds: ReadonlyArray<string>,
  activeId: string | null | undefined
): boolean {
  const targets = selectedIds.length > 0 ? selectedIds : activeId ? [activeId] : [];
  if (targets.length === 0) return false;
  return targets.some((id) => isLayerProtectedFromDelete(layers, id));
}

// Pure batch deletion helper
export function computeBatchDeleteLayers(
  layers: LayerItem[],
  selectedIds: string[],
  activeId: string,
  options?: { ignoreLocks?: boolean }
): { nextLayers: LayerItem[]; deletedIds: string[]; nextActiveId: string } {
  let targets = [...selectedIds];
  if (targets.length === 0 && activeId) {
    targets = [activeId];
  }
  if (targets.length === 0) {
    return { nextLayers: layers, deletedIds: [], nextActiveId: activeId };
  }

  if (!options?.ignoreLocks && targets.some((id) => isLayerProtectedFromDelete(layers, id))) {
    return { nextLayers: layers, deletedIds: [], nextActiveId: activeId };
  }

  const targetSet = new Set(targets);
  const allToDelete = new Set<string>();

  const collectDescendants = (parentId: string) => {
    for (const l of layers) {
      if (l.parentId === parentId) {
        allToDelete.add(l.id);
        if (isFolderLikeLayer(l)) collectDescendants(l.id);
      }
    }
  };

  for (const id of targetSet) {
    allToDelete.add(id);
    const item = layers.find((l) => l.id === id);
    if (isFolderLikeLayer(item)) {
      collectDescendants(id);
    }
  }

  // Ensure we don't delete all raster layers if user tries to delete everything
  const remainingRaster = layers.filter((l) => l.type === 'raster' && !allToDelete.has(l.id));
  if (remainingRaster.length === 0) {
    const preserved = layers.find((l) => l.id === 'layer-bg' || l.id.startsWith('layer-bg')) || layers.find((l) => l.type === 'raster');
    if (preserved) {
      allToDelete.delete(preserved.id);
    }
  }

  const nextLayers = layers
    .filter((l) => !allToDelete.has(l.id))
    .map((l) => {
      if (!l.parentId || !allToDelete.has(l.parentId)) return l;
      // Reparent any preserved child whose parent folder was deleted to the nearest surviving ancestor (or root)
      let curParent: string | null = l.parentId;
      let depth = 0;
      while (curParent && allToDelete.has(curParent) && depth < 64) {
        const parentNode = layers.find((p) => p.id === curParent);
        curParent = parentNode?.parentId ?? null;
        depth++;
      }
      return { ...l, parentId: curParent };
    });
  const nextActive = nextLayers.find((l) => l.type === 'raster') || nextLayers[0];
  const nextActiveId = nextActive ? nextActive.id : '';

  return {
    nextLayers,
    deletedIds: Array.from(allToDelete),
    nextActiveId,
  };
}

/**
 * Returns the canonical pre-order DFS flattening of the layer tree so every folder is
 * immediately followed by all of its recursive descendants in one contiguous slice, preserving
 * relative sibling order at every level (matching `buildLayerTree` and the Rust compositor).
 * Returns the original array reference when already in canonical order.
 */
export function normalizeLayerTreeOrder(layers: LayerItem[]): LayerItem[] {
  if (layers.length <= 1) return layers;

  const byId = new Map<string, LayerItem>();
  for (const layer of layers) {
    byId.set(layer.id, layer);
  }

  const childrenByParent = new Map<string, LayerItem[]>();
  const roots: LayerItem[] = [];
  for (const layer of layers) {
    const pid = layer.parentId;
    if (pid && pid !== layer.id && byId.has(pid)) {
      let list = childrenByParent.get(pid);
      if (!list) {
        list = [];
        childrenByParent.set(pid, list);
      }
      list.push(layer);
    } else {
      roots.push(layer);
    }
  }

  const ordered: LayerItem[] = [];
  const visited = new Set<string>();
  const visit = (node: LayerItem) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    ordered.push(node);
    const children = childrenByParent.get(node.id);
    if (children) {
      for (const child of children) {
        visit(child);
      }
    }
  };

  for (const root of roots) {
    visit(root);
  }
  // Safety fallback for cyclic parentId references (if ever encountered in corrupt data)
  if (ordered.length < layers.length) {
    for (const layer of layers) {
      visit(layer);
    }
  }

  let unchanged = ordered.length === layers.length;
  if (unchanged) {
    for (let i = 0; i < layers.length; i++) {
      if (ordered[i] !== layers[i]) {
        unchanged = false;
        break;
      }
    }
  }
  return unchanged ? layers : ordered;
}

/**
 * Returns the last index in `layers` occupied by `folderId` or any of its recursive descendants.
 */
export function getLastSubtreeIndex(layers: ReadonlyArray<LayerItem>, folderId: string): number {
  const folderIdx = layers.findIndex((l) => l.id === folderId);
  if (folderIdx < 0) return -1;
  const descendants = new Set(getFolderDescendantIds(layers as LayerItem[], folderId));
  let lastIdx = folderIdx;
  for (let i = folderIdx + 1; i < layers.length; i++) {
    if (descendants.has(layers[i].id)) {
      lastIdx = i;
    }
  }
  return lastIdx;
}

/**
 * Pure helper to move a single layer (or folder subtree) into `targetFolderId` (or to root when
 * `null`), relocating it into a contiguous tree position.
 */
export function computeMoveLayerToFolder(
  layers: LayerItem[],
  id: string,
  targetFolderId: string | null
): LayerItem[] {
  const item = layers.find((l) => l.id === id);
  if (!item || item.id === targetFolderId || item.parentId === targetFolderId) {
    return layers;
  }

  if (isFolderLikeLayer(item) && targetFolderId) {
    let curr: LayerItem | undefined = layers.find((l) => l.id === targetFolderId);
    let depth = 0;
    while (curr && depth < 64) {
      if (curr.id === id) return layers;
      curr = curr.parentId ? layers.find((l) => l.id === curr?.parentId) : undefined;
      depth++;
    }
  }

  // Remember the topmost enclosing ancestor before moving out to root
  let topOldAncestorId: string | null = null;
  if (!targetFolderId && item.parentId) {
    let curr: LayerItem | undefined = layers.find((l) => l.id === item.parentId);
    let depth = 0;
    while (curr && depth < 64) {
      topOldAncestorId = curr.id;
      curr = curr.parentId ? layers.find((l) => l.id === curr?.parentId) : undefined;
      depth++;
    }
  }

  const movingIds = new Set<string>([id]);
  if (isFolderLikeLayer(item)) {
    for (const descId of getFolderDescendantIds(layers, id)) {
      movingIds.add(descId);
    }
  }

  const movingItems = layers
    .filter((l) => movingIds.has(l.id))
    .map((l) => (l.id === id ? { ...l, parentId: targetFolderId } : l));

  const remaining = layers.filter((l) => !movingIds.has(l.id));
  let insertIdx = 0;
  if (targetFolderId) {
    const folderIdx = remaining.findIndex((l) => l.id === targetFolderId);
    if (folderIdx < 0) return layers;
    insertIdx = folderIdx + 1;
  } else if (topOldAncestorId) {
    const lastAncIdx = getLastSubtreeIndex(remaining, topOldAncestorId);
    insertIdx = lastAncIdx >= 0 ? lastAncIdx + 1 : 0;
  }

  remaining.splice(insertIdx, 0, ...movingItems);
  return normalizeLayerTreeOrder(remaining);
}

export interface ResolvedLayerDropTarget {
  /** Layer ID passed to `onReorderLayers` (e.g. enclosing folder when exiting a group). */
  targetId: string;
  position: 'above' | 'below' | 'inside';
  /** Row where the drop indicator should be rendered. */
  visualRowId: string;
  /** Target nesting depth of the dropped layer (0 = root full-width line, >0 = indented line). */
  targetDepth: number;
}

export interface ResolveLayerDropTargetParams {
  layers: ReadonlyArray<LayerItem>;
  draggedIds: ReadonlyArray<string>;
  hoveredLayerId: string;
  yRatio: number;
  isLastVisibleRow?: boolean;
  isPastBottomEdge?: boolean;
  visibleLayerIds?: ReadonlySet<string> | null;
}

/**
 * Resolves the logical drop target, visual indicator row, and target nesting depth when
 * dragging layers over a row in the Layers panel.
 */
export function resolveLayerDropTarget({
  layers,
  draggedIds,
  hoveredLayerId,
  yRatio,
  isLastVisibleRow = false,
  isPastBottomEdge = false,
  visibleLayerIds = null,
}: ResolveLayerDropTargetParams): ResolvedLayerDropTarget | null {
  const byId = new Map(layers.map((l) => [l.id, l] as const));
  const targetLayer = byId.get(hoveredLayerId);
  if (!targetLayer) return null;

  const getDepth = (layer: LayerItem): number => {
    let d = 0;
    let cur = layer.parentId;
    const seen = new Set<string>([layer.id]);
    while (cur && !seen.has(cur) && d < 64) {
      seen.add(cur);
      const p = byId.get(cur);
      if (!p) break;
      d += 1;
      cur = p.parentId;
    }
    return d;
  };

  const isRowVisible = (l: LayerItem): boolean =>
    !visibleLayerIds || visibleLayerIds.has(l.id);

  const targetDepth = getDepth(targetLayer);

  // 1. Dragging into empty space strictly below the bottom-most nested row -> root below topmost ancestor
  if (isLastVisibleRow && targetLayer.parentId && isPastBottomEdge) {
    let topAnc: LayerItem = targetLayer;
    let depth = 0;
    while (topAnc.parentId && depth < 64) {
      const parent = byId.get(topAnc.parentId);
      if (!parent) break;
      topAnc = parent;
      depth++;
    }
    if (!draggedIds.includes(topAnc.id)) {
      return {
        targetId: topAnc.id,
        position: 'below',
        visualRowId: hoveredLayerId,
        targetDepth: getDepth(topAnc),
      };
    }
    return {
      targetId: hoveredLayerId,
      position: 'below',
      visualRowId: hoveredLayerId,
      targetDepth,
    };
  }

  // 2. Folder rows (expanded with visible children vs collapsed/empty)
  if (isFolderLikeLayer(targetLayer)) {
    const hasVisibleChildren =
      !targetLayer.collapsed &&
      layers.some((l) => l.parentId === targetLayer.id && isRowVisible(l));
    if (hasVisibleChildren) {
      if (yRatio <= 0.25) {
        return {
          targetId: hoveredLayerId,
          position: 'above',
          visualRowId: hoveredLayerId,
          targetDepth,
        };
      }
      return {
        targetId: hoveredLayerId,
        position: 'inside',
        visualRowId: hoveredLayerId,
        targetDepth: targetDepth + 1,
      };
    }
    if (yRatio <= 0.25) {
      return {
        targetId: hoveredLayerId,
        position: 'above',
        visualRowId: hoveredLayerId,
        targetDepth,
      };
    }
    if (yRatio < 0.75) {
      return {
        targetId: hoveredLayerId,
        position: 'inside',
        visualRowId: hoveredLayerId,
        targetDepth: targetDepth + 1,
      };
    }
    return {
      targetId: hoveredLayerId,
      position: 'below',
      visualRowId: hoveredLayerId,
      targetDepth,
    };
  }

  // 3. Non-folder layers: check if this is the last visible child of an enclosing parent folder
  if (yRatio <= 0.5) {
    return {
      targetId: hoveredLayerId,
      position: 'above',
      visualRowId: hoveredLayerId,
      targetDepth,
    };
  }

  if (targetLayer.parentId && yRatio >= 0.75) {
    const parent = byId.get(targetLayer.parentId);
    if (parent && !draggedIds.includes(parent.id)) {
      const visibleSiblings = layers.filter(
        (l) => l.parentId === parent.id && isRowVisible(l)
      );
      const isLastVisibleChild =
        visibleSiblings.length > 0 &&
        visibleSiblings[visibleSiblings.length - 1].id === targetLayer.id;
      if (isLastVisibleChild) {
        return {
          targetId: parent.id,
          position: 'below',
          visualRowId: hoveredLayerId,
          targetDepth: getDepth(parent),
        };
      }
    }
  }

  return {
    targetId: hoveredLayerId,
    position: 'below',
    visualRowId: hoveredLayerId,
    targetDepth,
  };
}

// Pure group selected layers helper
export function getFolderDescendantIds(layers: LayerItem[], folderId: string): string[] {
  const descendants: string[] = [];
  const collect = (parentId: string) => {
    for (const l of layers) {
      if (l.parentId === parentId) {
        descendants.push(l.id);
        if (isFolderLikeLayer(l)) {
          collect(l.id);
        }
      }
    }
  };
  collect(folderId);
  return descendants;
}

export type LiquifyLayerResolution =
  | { ok: true; multiLayer: boolean; layerIds: string[] | null }
  | { ok: false; reason: 'no-active-layer' | 'no-selected-layers' };

/**
 * Resolves which layers a Liquify stroke should warp for the chosen target.
 * - `current`: the active raster layer (must be unlocked and visible).
 * - `selected`: every multi-selected raster layer; selected folders contribute their raster
 *   descendants. Locked or hidden layers are skipped.
 * - `visible`: delegated to the engine (`multiLayer = true`, no explicit ids), which warps every
 *   visible, unlocked raster layer except the paper background.
 */
export function resolveLiquifyTargetLayers(
  target: LiquifyTarget,
  layers: LayerItem[],
  activeLayerId: string | null | undefined,
  selectedLayerIds: readonly string[],
  isLayerEffectivelyVisible: (layer: LayerItem) => boolean
): LiquifyLayerResolution {
  const isEditableRaster = (l: LayerItem | undefined): l is LayerItem =>
    Boolean(l && l.type === 'raster' && !l.locked && isLayerEffectivelyVisible(l));

  if (target === 'visible') {
    return { ok: true, multiLayer: true, layerIds: null };
  }

  if (target === 'selected') {
    const byId = new Map(layers.map((l) => [l.id, l] as const));
    const picked: string[] = [];
    const seen = new Set<string>();
    const push = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      if (isEditableRaster(byId.get(id))) picked.push(id);
    };
    const source =
      selectedLayerIds.length > 0 ? selectedLayerIds : activeLayerId ? [activeLayerId] : [];
    for (const id of source) {
      const layer = byId.get(id);
      if (!layer) continue;
      if (isFolderLikeLayer(layer)) {
        for (const childId of getFolderDescendantIds(layers, id)) push(childId);
      } else {
        push(id);
      }
    }
    return picked.length > 0
      ? { ok: true, multiLayer: picked.length > 1, layerIds: picked }
      : { ok: false, reason: 'no-selected-layers' };
  }

  const active = activeLayerId ? layers.find((l) => l.id === activeLayerId) : undefined;
  return isEditableRaster(active)
    ? { ok: true, multiLayer: false, layerIds: [active.id] }
    : { ok: false, reason: 'no-active-layer' };
}

/**
 * Moves a layer one step up/down among its siblings (same parent folder), carrying a folder's
 * whole subtree with it and stepping over a neighbouring folder as a single block. Returns
 * `null` when the layer is already at the edge of its folder.
 */
export function computeMoveLayerStep(
  layers: LayerItem[],
  id: string,
  direction: 'up' | 'down'
): LayerItem[] | null {
  const item = layers.find((l) => l.id === id);
  if (!item) return null;
  const ids = new Set(layers.map((l) => l.id));
  const parentOf = (l: LayerItem) => (l.parentId && ids.has(l.parentId) ? l.parentId : null);
  const parent = parentOf(item);
  const siblings = layers.filter((l) => parentOf(l) === parent);
  const sIdx = siblings.findIndex((l) => l.id === id);
  const neighbor = siblings[direction === 'up' ? sIdx - 1 : sIdx + 1];
  if (!neighbor) return null;

  const blockOf = (l: LayerItem) =>
    new Set([l.id, ...(isFolderLikeLayer(l) ? getFolderDescendantIds(layers, l.id) : [])]);
  const moving = blockOf(item);
  const movingItems = layers.filter((l) => moving.has(l.id));
  const rest = layers.filter((l) => !moving.has(l.id));
  const neighborBlock = blockOf(neighbor);
  const neighborIdx = rest.reduce<number[]>((acc, l, i) => {
    if (neighborBlock.has(l.id)) acc.push(i);
    return acc;
  }, []);
  if (neighborIdx.length === 0) return null;
  const insertAt =
    direction === 'up' ? Math.min(...neighborIdx) : Math.max(...neighborIdx) + 1;
  return [...rest.slice(0, insertAt), ...movingItems, ...rest.slice(insertAt)];
}

/**
 * Next / previous layer row as shown in the Layers panel (top-to-bottom, skipping rows hidden
 * inside collapsed folders). Used by "Select Upper/Lower Layer".
 */
export function getAdjacentVisibleLayerId(
  layers: LayerItem[],
  activeId: string,
  direction: 'up' | 'down'
): string | null {
  const ids = new Set(layers.map((l) => l.id));
  const byId = new Map(layers.map((l) => [l.id, l]));
  const rows: string[] = [];
  const visit = (parentId: string | null) => {
    for (const l of layers) {
      const p = l.parentId && ids.has(l.parentId) ? l.parentId : null;
      if (p !== parentId) continue;
      rows.push(l.id);
      if (isFolderLikeLayer(l) && !byId.get(l.id)?.collapsed) visit(l.id);
    }
  };
  visit(null);
  const idx = rows.indexOf(activeId);
  if (idx < 0) return rows[0] ?? null;
  const next = rows[direction === 'up' ? idx - 1 : idx + 1];
  return next ?? null;
}

export interface ComputeMergeFolderResult {
  folder: LayerItem;
  descendantLayers: LayerItem[];
  descendantIds: string[];
  mergedLayer: LayerItem;
  nextLayers: LayerItem[];
}

// Pure folder-to-single-layer merge tree computation
export function computeMergeFolderLayers(
  layers: LayerItem[],
  folderId: string,
  customMergedId?: string
): ComputeMergeFolderResult | null {
  const folderIdx = layers.findIndex((l) => l.id === folderId);
  if (folderIdx < 0) return null;

  const folder = layers[folderIdx];
  if (!folder || !isFolderLikeLayer(folder) || folder.locked) {
    return null;
  }

  const descendantIds = getFolderDescendantIds(layers, folder.id);
  const descendantIdSet = new Set(descendantIds);
  // Preserve stack order (top-to-bottom) for descendants
  const descendantLayers = layers.filter((l) => descendantIdSet.has(l.id));

  const mergedId =
    customMergedId || `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

  const mergedLayer: LayerItem = {
    id: mergedId,
    name: folder.name,
    type: 'raster',
    visible: folder.visible,
    opacity: folder.opacity,
    blendMode: folder.blendMode === 'pass-through' ? 'normal' : folder.blendMode,
    locked: false,
    clipped: folder.clipped,
    parentId: folder.parentId,
    thumbnailUrl: '',
    isReference: folder.isReference,
    expressionColor: folder.expressionColor ?? 'color',
    monoThreshold: folder.monoThreshold ?? 128,
    monoExpressBlack: folder.monoExpressBlack ?? true,
    monoExpressWhite: folder.monoExpressWhite ?? true,
    ...(folder.hasMask || folder.maskCanvas
      ? {
          hasMask: true,
          maskCanvas: folder.maskCanvas,
          maskEnabled: folder.maskEnabled,
          maskLinked: folder.maskLinked,
          maskThumbnailUrl: folder.maskThumbnailUrl,
          maskVersion: folder.maskVersion,
        }
      : {}),
  };

  const nextLayers: LayerItem[] = [];
  for (const l of layers) {
    if (l.id === folder.id) {
      nextLayers.push(mergedLayer);
    } else if (!descendantIdSet.has(l.id)) {
      nextLayers.push(l);
    }
  }

  return {
    folder,
    descendantLayers,
    descendantIds,
    mergedLayer,
    nextLayers,
  };
}

export function createFolderLayer(
  id: string,
  name: string,
  parentId: string | null = null
): LayerItem {
  return {
    id,
    name,
    type: 'folder',
    visible: true,
    opacity: 1,
    blendMode: 'pass-through',
    locked: false,
    collapsed: false,
    parentId,
    thumbnailUrl: '',
  };
}

export function computeGroupLayers(
  layers: LayerItem[],
  selectedIds: string[],
  activeId: string,
  customFolderId?: string
): { nextLayers: LayerItem[]; newFolder: LayerItem } | null {
  let targets = [...selectedIds];
  if (targets.length === 0 && activeId) {
    targets = [activeId];
  }
  if (targets.length === 0) return null;

  const targetSet = new Set(targets);
  const selectedItems = layers.filter((l) => targetSet.has(l.id));
  if (selectedItems.length === 0) return null;

  const indices = selectedItems.map((l) => layers.indexOf(l)).filter((idx) => idx >= 0);
  const minIdx = Math.min(...indices);

  const firstParent = selectedItems[0].parentId;
  const allSameParent = selectedItems.every((l) => l.parentId === firstParent);
  const folderParentId = allSameParent ? firstParent : null;

  const folderId = customFolderId || `folder-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  let count = 1;
  const prefixes = [t('Folder {n}', { n: '' }), 'Folder '];
  layers.forEach((l) => {
    const prefix = l.type === 'folder' ? prefixes.find((p) => l.name.startsWith(p)) : undefined;
    if (prefix !== undefined) {
      const num = parseInt(l.name.slice(prefix.length), 10);
      if (!isNaN(num) && num >= count) count = num + 1;
    }
  });

  const newFolder = createFolderLayer(folderId, t('Folder {n}', { n: count }), folderParentId);

  const movingIds = new Set<string>();
  const getDescendants = (parentId: string) => {
    for (const l of layers) {
      if (l.parentId === parentId) {
        movingIds.add(l.id);
        if (isFolderLikeLayer(l)) getDescendants(l.id);
      }
    }
  };
  for (const item of selectedItems) {
    movingIds.add(item.id);
    if (isFolderLikeLayer(item)) getDescendants(item.id);
  }

  const movingItems = layers
    .filter((l) => movingIds.has(l.id))
    .map((l) => {
      if (!l.parentId || !movingIds.has(l.parentId)) {
        return { ...l, parentId: folderId };
      }
      return l;
    });

  const remaining = layers.filter((l) => !movingIds.has(l.id));
  let targetInsertIdx = Math.min(minIdx, remaining.length);
  if (folderParentId === null && targetInsertIdx < remaining.length) {
    // Avoid splitting an existing folder when grouping mixed-parent layers at root level
    let enclosing = remaining[targetInsertIdx];
    let depth = 0;
    while (enclosing?.parentId && depth < 64) {
      const parent = remaining.find((l) => l.id === enclosing.parentId);
      if (!parent) break;
      enclosing = parent;
      depth++;
    }
    if (enclosing && enclosing !== remaining[targetInsertIdx]) {
      const topIdx = remaining.findIndex((l) => l.id === enclosing.id);
      if (topIdx >= 0) targetInsertIdx = topIdx;
    }
  }

  const nextLayers = normalizeLayerTreeOrder([
    ...remaining.slice(0, targetInsertIdx),
    newFolder,
    ...movingItems,
    ...remaining.slice(targetInsertIdx),
  ]);

  return { nextLayers, newFolder };
}

// Pure drag-and-drop / reordering helper
export function computeBatchReorderLayers(
  layers: LayerItem[],
  selectedIds: string[],
  draggedId: string,
  targetId: string,
  position: 'above' | 'below' | 'inside'
): LayerItem[] {
  if (draggedId === targetId) return layers;

  const isMultiDrag = selectedIds.length > 1 && selectedIds.includes(draggedId);
  const rootIds = isMultiDrag ? selectedIds : [draggedId];

  const targetIdx = layers.findIndex((l) => l.id === targetId);
  if (targetIdx < 0) return layers;
  const targetItem = layers[targetIdx];

  const getDescendantIds = (parentId: string): string[] => {
    const ids: string[] = [];
    for (const item of layers) {
      if (item.parentId === parentId) {
        ids.push(item.id);
        ids.push(...getDescendantIds(item.id));
      }
    }
    return ids;
  };

  const movingIds = new Set<string>();
  for (const id of rootIds) {
    movingIds.add(id);
    const item = layers.find((l) => l.id === id);
    if (isFolderLikeLayer(item)) {
      getDescendantIds(id).forEach((descId) => movingIds.add(descId));
    }
  }

  if (movingIds.has(targetId)) return layers;

  let currCheck: LayerItem | undefined = targetItem;
  while (currCheck) {
    if (movingIds.has(currCheck.id)) return layers;
    currCheck = layers.find((l) => l.id === currCheck?.parentId);
  }

  const newParentId = (position === 'inside' && isFolderLikeLayer(targetItem))
    ? targetItem.id
    : targetItem.parentId;

  const movingItems = layers
    .filter((l) => movingIds.has(l.id))
    .map((l) => {
      if (!l.parentId || !movingIds.has(l.parentId)) {
        return { ...l, parentId: newParentId };
      }
      return l;
    });

  const remaining = layers.filter((l) => !movingIds.has(l.id));
  const newTargetIdx = remaining.findIndex((l) => l.id === targetId);
  if (newTargetIdx < 0) return layers;

  let insertIdx = newTargetIdx;
  if (position === 'above') {
    insertIdx = newTargetIdx;
  } else if (position === 'inside') {
    insertIdx = newTargetIdx + 1;
  } else {
    // 'below': if target is a folder, skip past all of its descendants so we never split
    // a folder away from its children in the flat layer array.
    insertIdx = isFolderLikeLayer(targetItem)
      ? getLastSubtreeIndex(remaining, targetId) + 1
      : newTargetIdx + 1;
  }

  remaining.splice(insertIdx, 0, ...movingItems);
  return normalizeLayerTreeOrder(remaining);
}

// Pure batch visibility toggle
export function computeBatchVisibility(
  layers: LayerItem[],
  selectedIds: string[],
  targetId: string
): LayerItem[] {
  const isMulti = selectedIds.length > 1 && selectedIds.includes(targetId);
  if (!isMulti) {
    return layers.map((l) => (l.id === targetId ? { ...l, visible: !l.visible } : l));
  }
  const target = layers.find((l) => l.id === targetId);
  const newVisible = target ? !target.visible : true;
  const selectedSet = new Set(selectedIds);
  return layers.map((l) => (selectedSet.has(l.id) ? { ...l, visible: newVisible } : l));
}

// Pure batch lock toggle
export function computeBatchLock(
  layers: LayerItem[],
  selectedIds: string[],
  targetId: string
): LayerItem[] {
  const isMulti = selectedIds.length > 1 && selectedIds.includes(targetId);
  if (!isMulti) {
    return layers.map((l) => (l.id === targetId ? { ...l, locked: !l.locked } : l));
  }
  const target = layers.find((l) => l.id === targetId);
  const newLocked = target ? !target.locked : true;
  const selectedSet = new Set(selectedIds);
  return layers.map((l) => (selectedSet.has(l.id) ? { ...l, locked: newLocked } : l));
}

export function cloneComicFrames(frames: ComicFrame[]): ComicFrame[] {
  return frames.map((f) => ({
    ...f,
    polygon: f.polygon.map((p) => ({ x: p.x, y: p.y })),
  }));
}

export function cloneMaskCanvasForHistory(
  _canvas: HTMLCanvasElement | undefined
): HTMLCanvasElement | undefined {
  // Phase 6: Layer masks live exclusively in Rust crates/ink-engine (zero DOM mask canvases).
  return undefined;
}

export function cloneLayerItemForHistory(
  layer: LayerItem,
  cloneMask: boolean = false
): LayerItem {
  return {
    ...layer,
    maskCanvas: cloneMask && layer.maskCanvas ? cloneMaskCanvasForHistory(layer.maskCanvas) : layer.maskCanvas,
    comicFrames: layer.comicFrames ? cloneComicFrames(layer.comicFrames) : undefined,
    vectorStrokes: layer.vectorStrokes ? JSON.parse(JSON.stringify(layer.vectorStrokes)) : undefined,
    textData: layer.textData ? JSON.parse(JSON.stringify(layer.textData)) : undefined,
    adjustmentData: layer.adjustmentData ? JSON.parse(JSON.stringify(layer.adjustmentData)) : undefined,
    styles: layer.styles ? JSON.parse(JSON.stringify(layer.styles)) : undefined,
  };
}

export function createLayerTreeSnapshotDelta(
  beforeLayers: LayerItem[],
  afterLayers: LayerItem[],
  beforeActiveLayerId: string,
  afterActiveLayerId: string,
  options?: { cloneMasks?: boolean; coalesceKey?: string }
): LayerTreeDelta {
  const cloneMasks = Boolean(options?.cloneMasks);
  return {
    beforeLayers: beforeLayers.map((l) => cloneLayerItemForHistory(l, cloneMasks)),
    afterLayers: afterLayers.map((l) => cloneLayerItemForHistory(l, cloneMasks)),
    beforeActiveLayerId,
    afterActiveLayerId,
    coalesceKey: options?.coalesceKey,
  };
}

export interface ApplyLayerTreeDeltaResult {
  nextLayers: LayerItem[];
  nextActiveLayerId: string | null;
  removedLayerIds: string[];
  addedLayers: LayerItem[];
}

// Pure undo/redo application of a LayerTreeDelta (both targeted frame deltas and full tree snapshots)
export function applyLayerTreeDelta(
  layers: LayerItem[],
  currentActiveLayerId: string,
  delta: LayerTreeDelta,
  direction: 'undo' | 'redo'
): ApplyLayerTreeDeltaResult {
  // Full snapshot path: handles arbitrary add, delete, duplicate, group, merge, reorder, property & mask changes
  if (delta.beforeLayers && delta.afterLayers) {
    const targetSnapshot = direction === 'undo' ? delta.beforeLayers : delta.afterLayers;
    const prevIdSet = new Set(layers.map((l) => l.id));
    const targetIdSet = new Set(targetSnapshot.map((l) => l.id));

    const removedLayerIds: string[] = [];
    for (const l of layers) {
      if (!targetIdSet.has(l.id)) {
        removedLayerIds.push(l.id);
      }
    }

    const nextLayers = targetSnapshot.map((l) => cloneLayerItemForHistory(l));
    const addedLayers = nextLayers.filter((l) => !prevIdSet.has(l.id));

    const desiredActiveId =
      direction === 'undo' ? delta.beforeActiveLayerId : delta.afterActiveLayerId;
    let nextActiveLayerId: string | null = null;
    if (desiredActiveId && nextLayers.some((l) => l.id === desiredActiveId)) {
      nextActiveLayerId = desiredActiveId;
    } else if (
      removedLayerIds.includes(currentActiveLayerId) ||
      (currentActiveLayerId && !nextLayers.some((l) => l.id === currentActiveLayerId))
    ) {
      const fallback = nextLayers.find((l) => l.type === 'raster') || nextLayers[0];
      nextActiveLayerId = fallback ? fallback.id : '';
    }

    return { nextLayers, nextActiveLayerId, removedLayerIds, addedLayers };
  }

  let nextLayers = [...layers];
  const removedLayerIds: string[] = [];
  const addedLayers: LayerItem[] = [];

  if (direction === 'undo') {
    if (delta.updatedLayers && delta.updatedLayers.length > 0) {
      const updateMap = new Map(delta.updatedLayers.map((u) => [u.layerId, u]));
      nextLayers = nextLayers.map((l) => {
        const upd = updateMap.get(l.id);
        if (!upd) return l;
        return {
          ...l,
          comicFrames: upd.beforeComicFrames ? cloneComicFrames(upd.beforeComicFrames) : undefined,
        };
      });
    }

    if (delta.addedLayers && delta.addedLayers.length > 0) {
      const addedIdSet = new Set(delta.addedLayers.map((l) => l.id));
      for (const l of nextLayers) {
        if (addedIdSet.has(l.id)) {
          removedLayerIds.push(l.id);
        }
      }
      if (removedLayerIds.length > 0) {
        const removedSet = new Set(removedLayerIds);
        nextLayers = nextLayers
          .filter((l) => !removedSet.has(l.id))
          .map((l) => (l.parentId && removedSet.has(l.parentId) ? { ...l, parentId: null } : l));
      }
    }

    let nextActiveLayerId: string | null = null;
    if (delta.beforeActiveLayerId && nextLayers.some((l) => l.id === delta.beforeActiveLayerId)) {
      nextActiveLayerId = delta.beforeActiveLayerId;
    } else if (
      removedLayerIds.includes(currentActiveLayerId) ||
      (currentActiveLayerId && !nextLayers.some((l) => l.id === currentActiveLayerId))
    ) {
      const fallback = nextLayers.find((l) => l.type === 'raster') || nextLayers[0];
      nextActiveLayerId = fallback ? fallback.id : '';
    }

    return { nextLayers, nextActiveLayerId, removedLayerIds, addedLayers };
  }

  // direction === 'redo'
  if (delta.updatedLayers && delta.updatedLayers.length > 0) {
    const updateMap = new Map(delta.updatedLayers.map((u) => [u.layerId, u]));
    nextLayers = nextLayers.map((l) => {
      const upd = updateMap.get(l.id);
      if (!upd) return l;
      return {
        ...l,
        comicFrames: upd.afterComicFrames ? cloneComicFrames(upd.afterComicFrames) : undefined,
      };
    });
  }

  if (delta.addedLayers && delta.addedLayers.length > 0) {
    const existingIds = new Set(nextLayers.map((l) => l.id));
    const toAdd = delta.addedLayers
      .filter((al) => !existingIds.has(al.id))
      .map((al) => cloneLayerItemForHistory(al));

    if (toAdd.length > 0) {
      let insertIdx: number;
      if (delta.insertBeforeLayerId) {
        const anchorIdx = nextLayers.findIndex((l) => l.id === delta.insertBeforeLayerId);
        insertIdx =
          anchorIdx >= 0
            ? anchorIdx
            : Math.max(0, Math.min(delta.insertIndex ?? 0, nextLayers.length));
      } else {
        insertIdx = Math.max(0, Math.min(delta.insertIndex ?? 0, nextLayers.length));
      }
      nextLayers.splice(insertIdx, 0, ...toAdd);
      addedLayers.push(...toAdd);
    }
  }

  let nextActiveLayerId: string | null = null;
  if (delta.afterActiveLayerId && nextLayers.some((l) => l.id === delta.afterActiveLayerId)) {
    nextActiveLayerId = delta.afterActiveLayerId;
  }

  return { nextLayers, nextActiveLayerId, removedLayerIds, addedLayers };
}
