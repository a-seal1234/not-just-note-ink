import type { LayerItem } from '../types/editor';
import type { WireLayerItem } from '../types/multiplayer';
import type { multiplayerService } from '../services/multiplayerService';
import { hasTileBackedLayer } from '../types/editor';
import { diffWireLayerTrees, serializeLayersForWireCached } from './collabSyncUtils';
import type { LayerTreeFlushOptions, LayerTreeFlushResult } from './collabLayerTreeFlush';

/** The `multiplayerService` methods a layer tree diff may call. */
export type LayerTreeDiffSender = Pick<
  typeof multiplayerService,
  | 'sendLayerRename'
  | 'sendLayerVisibility'
  | 'sendLayerOpacity'
  | 'sendLayerUpdate'
  | 'sendLayerAdd'
  | 'sendLayerTreeSync'
  | 'sendNativeLayerMask'
  | 'streamNativeLayerTiles'
>;

/** State one collab session keeps between diffs (the last tree peers received). */
export interface LayerTreeDiffContext {
  /** Connected and initialised (the baseline tree was recorded). */
  isLive: () => boolean;
  /** The local role may change the canvas (viewers only track the baseline). */
  canMutate: () => boolean;
  sourceRef: { current: LayerItem[] };
  wireRef: { current: WireLayerItem[] };
}

/**
 * Broadcasts the difference between `nextLayers` and the tree peers last received, then records
 * `nextLayers` as the new baseline, so running it again with the same list (the reactive effect
 * after a synchronous {@link flushLayerTreeDiffNow}) sends nothing.
 */
export function runLayerTreeDiffStep(
  nextLayers: LayerItem[],
  ctx: LayerTreeDiffContext,
  sender: LayerTreeDiffSender,
  options?: LayerTreeFlushOptions
): LayerTreeFlushResult {
    const result: LayerTreeFlushResult = { sent: false, addedLayerIds: [], streamedLayerIds: [] };
    if (!ctx.isLive()) return result;
    if (nextLayers === ctx.sourceRef.current) return result;

    const nextWire = serializeLayersForWireCached(
      nextLayers,
      ctx.sourceRef.current,
      ctx.wireRef.current
    );

    if (!ctx.canMutate()) {
      ctx.sourceRef.current = nextLayers;
      ctx.wireRef.current = nextWire;
      return result;
    }

    const prevWire = ctx.wireRef.current;
    ctx.sourceRef.current = nextLayers;
    ctx.wireRef.current = nextWire;
    if (nextWire === prevWire || options?.isMadeByPeers) return result;

    const diff = diffWireLayerTrees(prevWire, nextWire);
    if (diff.kind === 'none') return result;
    result.sent = true;
    const skipTiles = new Set(options?.skipTileStreamLayerIds ?? []);

    if (diff.kind === 'single-update') {
      const patchKeys = Object.keys(diff.patch);
      if (diff.clearedFields.length === 0 && patchKeys.length === 1) {
        const onlyKey = patchKeys[0];
        if (onlyKey === 'name' && typeof diff.patch.name === 'string') {
          sender.sendLayerRename(diff.layerId, diff.patch.name);
        } else if (onlyKey === 'visible' && typeof diff.patch.visible === 'boolean') {
          sender.sendLayerVisibility(diff.layerId, diff.patch.visible);
        } else if (onlyKey === 'opacity' && typeof diff.patch.opacity === 'number') {
          sender.sendLayerOpacity(diff.layerId, diff.patch.opacity);
        } else {
          sender.sendLayerUpdate(diff.layerId, diff.patch);
        }
      } else {
        sender.sendLayerUpdate(diff.layerId, diff.patch, diff.clearedFields);
      }

      if (diff.maskCreated) {
        const target = nextLayers.find((l) => l.id === diff.layerId);
        if (target && (target.hasMask || target.maskCanvas)) {
          sender.sendNativeLayerMask(target.id);
        }
      }
      if (diff.rasterized && !skipTiles.has(diff.layerId)) {
        sender.streamNativeLayerTiles(diff.layerId);
        result.streamedLayerIds.push(diff.layerId);
      }
      return result;
    }

    // Structural mutation: reorder, group, multi-delete, duplicate, merge, split frame folder, paste/import, batch toggle
    const dirtyTileLayerIds: string[] = [];
    for (const addedId of diff.addedLayerIds) {
      result.addedLayerIds.push(addedId);
      const addedLayer = nextLayers.find((l) => l.id === addedId);
      if (addedLayer && hasTileBackedLayer(addedLayer) && addedLayer.type !== 'text') {
        dirtyTileLayerIds.push(addedId);
      }
    }

    // Fast-path pure single-layer addition via granular LAYER_ADD (avoids broadcasting full tree
    // and converges cleanly with concurrent reorders on other peers)
    let sentGranularAdd = false;
    if (
      diff.addedLayerIds.length === 1 &&
      diff.removedLayerIds.length === 0 &&
      nextWire.length === prevWire.length + 1
    ) {
      const addedId = diff.addedLayerIds[0];
      const insertIndex = nextWire.findIndex((l) => l.id === addedId);
      if (insertIndex >= 0) {
        const remaining = nextWire.filter((l) => l.id !== addedId);
        if (diffWireLayerTrees(prevWire, remaining).kind === 'none') {
          sender.sendLayerAdd(nextWire[insertIndex], insertIndex);
          sentGranularAdd = true;
        }
      }
    }

    if (!sentGranularAdd) {
      sender.sendLayerTreeSync(nextWire, {
        dirtyTileLayerIds,
        removedLayerIds: diff.removedLayerIds,
      });
    }

    for (const tileLayerId of dirtyTileLayerIds) {
      if (skipTiles.has(tileLayerId)) continue;
      sender.streamNativeLayerTiles(tileLayerId);
      result.streamedLayerIds.push(tileLayerId);
    }

    for (const maskLayerId of diff.maskCreatedIds) {
      const maskLayer = nextLayers.find((l) => l.id === maskLayerId);
      if (maskLayer && (maskLayer.hasMask || maskLayer.maskCanvas)) {
        sender.sendNativeLayerMask(maskLayer.id);
      }
    }
    return result;
}
