import { useCallback } from 'react';
import { CanvasColorMode, CanvasDimensions, LayerItem } from '../../types/editor';
import {
  LayerClearableField,
  LayerMaskDataMessage,
  WireLayerItem,
} from '../../types/multiplayer';
import {
  applyRemoteLayerPatch,
  areVectorStrokesEqual,
  deepEqualWireValue,
  mergeRemoteLayerTree,
  mergeRemoteWireLayerIntoLocal,
} from '../../utils/collabSyncUtils';
import { documentStore } from '../../utils/documentStore';
import {
  addNativeLayer,
  addNativeLayerMask,
  createNativeDocument,
  deleteNativeLayer,
  ingestNativeDirtyRect,
  removeNativeLayerMask,
  requestNativeThumbnails,
  runSerializedNativeCollabOp,
  syncNativeLayers,
} from '../../utils/nativeEngineBridge';
import { computeBatchDeleteLayers, isBackgroundLayerId } from './layerTreeOps';
import { LayerManagerContext } from './types';
import { useLiveLayers } from './useLiveLayers';

export function useLayerCollabSync(
  ctx: LayerManagerContext,
  updateLayerThumbnail?: (id: string, immediate?: boolean) => void
) {
  const {
    dimensionsRef,
    activeSessionIdRef,
    setLayersSessionId,
    thumbDebounceTimersRef,
    setLayers,
    layersRef,
    activeLayerIdRef,
    setActiveLayerId,
    setSelectedLayerIds,
  } = ctx;
  const { liveDocument, syncLiveLayers, drawLiveLayer } = useLiveLayers(ctx);

  /**
   * Brings a peer's layer changes to the engine. The layer list alone never removes a mask there:
   * a local removal has its own undo step, and the list may arrive before it.
   */
  const syncPeerLayers = useCallback(
    async (docId: string, before: LayerItem[], after: LayerItem[]) => {
      const masked = new Set(before.filter((l) => l.hasMask || l.maskCanvas).map((l) => l.id));
      for (const { id, hasMask, maskCanvas } of after) {
        if (!masked.has(id) || hasMask || maskCanvas) continue;
        const live = liveDocument(docId)?.layers.find((l) => l.id === id);
        if (live && !live.hasMask) await removeNativeLayerMask(docId, id, false, false);
      }
      await syncLiveLayers(docId);
    },
    [liveDocument, syncLiveLayers]
  );

  const addRemoteLayer = useCallback(
    (
      wireLayer: LayerItem | WireLayerItem,
      insertIndex?: number,
      onCommitted?: (nextLayers: LayerItem[]) => void
    ) => {
      const dims = dimensionsRef.current;
      const docId = activeSessionIdRef.current;
      const hydrated = mergeRemoteWireLayerIntoLocal(undefined, wireLayer as WireLayerItem, dims);

      setLayers((prev) => {
        if (prev.some((l) => l.id === hydrated.id)) {
          onCommitted?.(prev);
          return prev;
        }
        const next = [...prev];
        if (insertIndex !== undefined && insertIndex >= 0 && insertIndex <= next.length) {
          next.splice(insertIndex, 0, hydrated);
        } else {
          const bgIdx = next.findIndex((l) => isBackgroundLayerId(l.id));
          if (bgIdx >= 0) {
            next.splice(bgIdx, 0, hydrated);
          } else {
            next.push(hydrated);
          }
        }
        layersRef.current = next;
        onCommitted?.(next);
        return next;
      });

      if (docId) {
        // Serialized with every other incoming native op: a BINARY_TILE for this layer that
        // arrives right behind LAYER_ADD must wait until the layer exists natively.
        void runSerializedNativeCollabOp(async () => {
          const live = liveDocument(docId)?.layers.find((l) => l.id === hydrated.id);
          await addNativeLayer(docId, live ?? hydrated, insertIndex, false);
          if (hydrated.textData || hydrated.vectorStrokes?.length) {
            await drawLiveLayer(docId, hydrated.id);
            updateLayerThumbnail?.(hydrated.id, true);
          }
        }).catch(() => {});
      }
    },
    [
      activeSessionIdRef,
      dimensionsRef,
      drawLiveLayer,
      layersRef,
      liveDocument,
      setLayers,
      updateLayerThumbnail,
    ]
  );

  const deleteRemoteLayer = useCallback(
    (layerId: string, onCommitted?: (nextLayers: LayerItem[]) => void) => {
      const docId = activeSessionIdRef.current;
      const prev = layersRef.current;
      const res = computeBatchDeleteLayers(prev, [layerId], activeLayerIdRef.current, {
        ignoreLocks: true,
      });
      if (res.deletedIds.length === 0) {
        onCommitted?.(prev);
        return;
      }
      for (const delId of res.deletedIds) {
        const timer = thumbDebounceTimersRef.current.get(delId);
        if (timer) {
          clearTimeout(timer);
          thumbDebounceTimersRef.current.delete(delId);
        }
      }
      layersRef.current = res.nextLayers;
      setLayers(res.nextLayers);
      if (res.deletedIds.includes(activeLayerIdRef.current)) {
        setActiveLayerId(res.nextActiveId);
      } else {
        setSelectedLayerIds((prevSel) => prevSel.filter((sid) => !res.deletedIds.includes(sid)));
      }
      onCommitted?.(res.nextLayers);
      if (docId) {
        void runSerializedNativeCollabOp(() => deleteNativeLayer(docId, layerId, false)).catch(
          () => {}
        );
      }
    },
    [
      activeLayerIdRef,
      activeSessionIdRef,
      layersRef,
      setActiveLayerId,
      setLayers,
      setSelectedLayerIds,
      thumbDebounceTimersRef,
    ]
  );

  const applyRemoteLayerUpdate = useCallback(
    (
      layerId: string,
      patch: Partial<WireLayerItem>,
      clearedFields?: LayerClearableField[],
      onCommitted?: (nextLayers: LayerItem[]) => void
    ) => {
      const dims = dimensionsRef.current;
      const docId = activeSessionIdRef.current;
      const prev = layersRef.current;
      let found = false;
      let needsRender = false;

      const next = prev.map((l) => {
        if (l.id !== layerId) return l;
        found = true;
        const updated = applyRemoteLayerPatch(l, patch, clearedFields, dims);
        if (
          updated.type === 'text' &&
          updated.textData &&
          !deepEqualWireValue(l.textData, updated.textData)
        ) {
          needsRender = true;
        }
        if (
          updated.type === 'vector' &&
          patch.vectorStrokes !== undefined &&
          !areVectorStrokesEqual(l.vectorStrokes, updated.vectorStrokes)
        ) {
          needsRender = true;
        }
        return updated;
      });

      if (!found) {
        onCommitted?.(prev);
        return;
      }

      layersRef.current = next;
      setLayers(next);
      onCommitted?.(next);

      if (docId) {
        void runSerializedNativeCollabOp(async () => {
          await syncPeerLayers(docId, prev, next);
          if (!needsRender) return;
          await drawLiveLayer(docId, layerId);
          updateLayerThumbnail?.(layerId, true);
        }).catch(() => {});
      }
    },
    [
      activeSessionIdRef,
      dimensionsRef,
      drawLiveLayer,
      layersRef,
      setLayers,
      syncPeerLayers,
      updateLayerThumbnail,
    ]
  );

  const applyRemoteLayerTree = useCallback(
    (
      wireLayers: WireLayerItem[],
      removedLayerIds?: string[],
      onCommitted?: (nextLayers: LayerItem[]) => void
    ) => {
      const dims = dimensionsRef.current;
      const docId = activeSessionIdRef.current;
      const prev = layersRef.current;
      const mergeResult = mergeRemoteLayerTree(prev, wireLayers, removedLayerIds, dims);

      for (const remId of mergeResult.removedIds) {
        const timer = thumbDebounceTimersRef.current.get(remId);
        if (timer) {
          clearTimeout(timer);
          thumbDebounceTimersRef.current.delete(remId);
        }
      }

      const toRender = [...mergeResult.toRenderText, ...mergeResult.toRenderVector];
      const next = mergeResult.nextLayers;
      const mergedIds = new Set(next.map((l) => l.id));

      layersRef.current = next;
      setLayers(next);

      if (!mergedIds.has(activeLayerIdRef.current)) {
        const fallback =
          next.find((l) => l.type === 'raster' && !isBackgroundLayerId(l.id))?.id ||
          next[0]?.id ||
          '';
        setActiveLayerId(fallback);
      } else {
        setSelectedLayerIds((prevSel) => {
          const filtered = prevSel.filter((id) => mergedIds.has(id));
          return filtered.length > 0 ? filtered : [activeLayerIdRef.current];
        });
      }

      onCommitted?.(next);

      if (docId) {
        void runSerializedNativeCollabOp(async () => {
          await syncPeerLayers(docId, prev, next);
          for (const { id } of toRender) {
            await drawLiveLayer(docId, id);
            updateLayerThumbnail?.(id, true);
          }
        }).catch(() => {});
      }
    },
    [
      activeLayerIdRef,
      activeSessionIdRef,
      dimensionsRef,
      drawLiveLayer,
      layersRef,
      setActiveLayerId,
      setLayers,
      setSelectedLayerIds,
      syncPeerLayers,
      thumbDebounceTimersRef,
      updateLayerThumbnail,
    ]
  );

  // Apply binary grayscale mask directly into Rust sparse 8-bit mask tiles (zero DOM canvas)
  const applyRemoteMaskData = useCallback(
    (msg: LayerMaskDataMessage, onCommitted?: (nextLayers: LayerItem[]) => void) => {
      const docId = activeSessionIdRef.current;
      // Read BEFORE the state update below flips hasMask on.
      const hadMask = Boolean(layersRef.current.find((l) => l.id === msg.layerId)?.hasMask);

      setLayers((prev) => {
        let changed = false;
        const next = prev.map((l) => {
          if (l.id !== msg.layerId) return l;
          changed = true;
          return {
            ...l,
            hasMask: true,
            maskEnabled: l.maskEnabled ?? true,
            maskLinked: l.maskLinked ?? true,
            maskVersion: (l.maskVersion || 0) + 1,
          };
        });
        if (!changed) {
          onCommitted?.(prev);
          return prev;
        }
        layersRef.current = next;
        onCommitted?.(next);
        return next;
      });

      if (!docId || msg.isMergedByEngine || msg.width <= 0 || msg.height <= 0) return;

      const bytes =
        msg.solidFill !== undefined
          ? new Uint8Array(msg.width * msg.height).fill(
              Math.max(0, Math.min(255, Math.round(msg.solidFill)))
            )
          : msg.data;
      if (!bytes) return;

      // `addNativeLayerMask` re-initialises the mask (all tiles dropped). Doing that for every
      // packet erased the whole mask whenever a peer sent a partial mask delta, so only start
      // from a fresh mask for a full replace or when this layer has no mask yet; a full replace
      // is then a clean overwrite and partial deltas patch the existing mask in place.
      const needsInit = msg.isFullReplace || !hadMask;
      void runSerializedNativeCollabOp(async () => {
        if (needsInit) {
          await addNativeLayerMask(docId, msg.layerId, 255, false);
        }
        await ingestNativeDirtyRect({
          docId,
          layerId: msg.layerId,
          x: msg.x,
          y: msg.y,
          width: msg.width,
          height: msg.height,
          bytes,
          isMask: true,
          recordHistory: false,
          actionType: 'mask',
          label: 'Remote Mask',
          // A non-local peer id keeps Rust from mirroring this remote mask back to the room
          // as a local edit (native-engine://collab-local-pixels).
          peerId: msg.senderId != null ? String(msg.senderId) : 'remote',
        });
      })
        .then(() => requestNativeThumbnails(docId, [msg.layerId]))
        .catch(() => {});
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  const syncRemoteDocument = useCallback(
    (
      syncedLayers: Array<LayerItem | WireLayerItem>,
      assignedLayerId?: string,
      targetDocumentId?: string,
      syncDims?: CanvasDimensions,
      onCommitted?: (nextLayers: LayerItem[]) => void,
      syncMode?: CanvasColorMode
    ) => {
      for (const timer of thumbDebounceTimersRef.current.values()) {
        clearTimeout(timer);
      }
      thumbDebounceTimersRef.current.clear();

      const docId = targetDocumentId ?? activeSessionIdRef.current ?? `doc-collab-${Date.now()}`;
      documentStore.setActiveDocument(docId) ?? documentStore.getOrCreateSession(docId);
      activeSessionIdRef.current = docId;
      setLayersSessionId?.(docId);

      if (syncDims) {
        dimensionsRef.current = syncDims;
      }
      const dims = syncDims || dimensionsRef.current;

      const hydratedLayers: LayerItem[] = syncedLayers.map((raw) =>
        mergeRemoteWireLayerIntoLocal(undefined, raw as WireLayerItem, dims)
      );

      setLayers(hydratedLayers);
      layersRef.current = hydratedLayers;
      onCommitted?.(hydratedLayers);

      let resolvedActive = hydratedLayers[0]?.id || '';
      if (assignedLayerId && hydratedLayers.some((l) => l.id === assignedLayerId)) {
        resolvedActive = assignedLayerId;
      } else {
        const topRaster = hydratedLayers.find(
          (l) => l.type === 'raster' && !isBackgroundLayerId(l.id)
        );
        if (topRaster) resolvedActive = topRaster.id;
      }
      setActiveLayerId(resolvedActive);

      // Create + layer sync run as ONE serialized op so the BINARY_TILE frames that follow
      // DOC_SYNC_RESPONSE immediately are applied only after the document and its layers exist.
      // The host's colour mode is used: a hard-coded 'color' doc decoded grayscale / mono tiles
      // in the wrong format.
      void runSerializedNativeCollabOp(async () => {
        await createNativeDocument({
          docId,
          name: 'Collab Session',
          dimensions: dims,
          colorMode: syncMode ?? 'color',
          backgroundHex: 'transparent',
        });
        await syncNativeLayers(docId, hydratedLayers, resolvedActive);
        for (const layer of hydratedLayers) {
          if (layer.textData || layer.vectorStrokes?.length) await drawLiveLayer(docId, layer.id);
        }
      }).catch((err) => console.warn('[Collab] Remote document sync failed:', err));
    },
    [
      activeSessionIdRef,
      dimensionsRef,
      drawLiveLayer,
      layersRef,
      setActiveLayerId,
      setLayers,
      setLayersSessionId,
      thumbDebounceTimersRef,
    ]
  );

  return {
    addRemoteLayer,
    deleteRemoteLayer,
    applyRemoteLayerUpdate,
    applyRemoteLayerTree,
    applyRemoteMaskData,
    syncRemoteDocument,
  };
}
