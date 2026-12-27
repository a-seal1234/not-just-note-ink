import { useCallback } from 'react';
import {
  CanvasColorMode,
  CanvasDimensions,
  CanvasTextureSettings,
  LayerItem,
  LoadedDocument,
} from '../../types/editor';
import { documentStore } from '../../utils/documentStore';
import {
  clearNativeLayer,
  createNativeDocument,
  mergeNativeDown,
  mergeNativeFolder,
  requestNativeThumbnails,
  setNativeBackgroundColor,
  switchNativeDocument,
  syncNativeLayers,
} from '../../utils/nativeEngineBridge';
import { documentStoreActions } from '../../stores';
import { computeMergeFolderLayers, isBackgroundLayerId } from './layerTreeOps';
import { syncAllVectorMeshes } from '../../utils/vectorMeshSync';
import { LayerCanvasRegistryApi, LayerManagerContext } from './types';

function normalizeBackgroundColorValue(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'transparent') return 'transparent';
  const clean = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (/^[0-9a-f]{3}$/.test(clean)) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`;
  }
  if (/^[0-9a-f]{6}$/.test(clean)) {
    return `#${clean}`;
  }
  if (/^[0-9a-f]{8}$/.test(clean)) {
    return clean.slice(6, 8) === '00' ? 'transparent' : `#${clean.slice(0, 6)}`;
  }
  return null;
}

export function useLayerDocumentOps(
  ctx: LayerManagerContext,
  _canvasRegistry: Pick<LayerCanvasRegistryApi, 'updateLayerThumbnail'>
) {
  const {
    dimensionsRef,
    activeSessionIdRef,
    layersSessionIdRef,
    setLayersSessionId,
    defaultToneFrequencyRef,
    thumbDebounceTimersRef,
    setLayers,
    layersRef,
    activeLayerId,
    activeLayerIdRef,
    setActiveLayerId,
    setSelectedLayerIds,
  } = ctx;

  const clearActiveLayer = useCallback(() => {
    const targetId = activeLayerIdRef.current || activeLayerId;
    const docId = activeSessionIdRef.current;
    if (!targetId || !docId) return;
    void clearNativeLayer(docId, targetId, true).then(() => {
      void requestNativeThumbnails(docId, [targetId]);
    });
  }, [activeLayerId, activeLayerIdRef, activeSessionIdRef]);

  const setBackgroundColor = useCallback(
    (layerId: string, hex: string) => {
      const normalized = normalizeBackgroundColorValue(hex);
      if (!normalized) return;
      const currentLayers = layersRef.current;
      const target = currentLayers.find((l) => l.id === layerId);
      if (!target) return;
      const isBg = isBackgroundLayerId(target.id);
      if (!isBg && target.locked) return;

      const docId = activeSessionIdRef.current;
      const nextLayers = currentLayers.map((l) =>
        l.id === layerId
          ? {
              ...l,
              backgroundColor: normalized,
              // Clear stale raster thumbnail immediately so the updated solid color swatch is visible
              // even before the native 64x64 PNG returns (and in non-native/web environments).
              thumbnailUrl: '',
            }
          : l
      );
      layersRef.current = nextLayers;
      setLayers(nextLayers);
      if (docId) {
        documentStoreActions.markDocumentDirty(docId, true);
        void setNativeBackgroundColor(docId, layerId, normalized, true)
          .then((snap) => {
            if (
              !snap ||
              !Array.isArray(snap.layers) ||
              activeSessionIdRef.current !== docId ||
              (layersSessionIdRef && layersSessionIdRef.current !== docId)
            ) {
              return;
            }
            const updatedMeta = snap.layers.find((l) => l && l.id === layerId);
            if (!updatedMeta) return;
            setLayers((prev) => {
              const patched = prev.map((l) =>
                l.id === layerId
                  ? {
                      ...l,
                      backgroundColor: updatedMeta.backgroundColor ?? normalized,
                      thumbnailUrl: updatedMeta.thumbnailUrl ?? l.thumbnailUrl,
                    }
                  : l
              );
              layersRef.current = patched;
              return patched;
            });
          })
          .catch(() => {
            // Keep optimistic JS layer metadata on transient bridge error
          });
      }
    },
    [activeSessionIdRef, layersRef, layersSessionIdRef, setLayers]
  );

  const mergeDown = useCallback(
    (targetLayerId?: string): { targetId: string; removedId: string } | null => {
      const currentLayers = layersRef.current;
      const srcId = targetLayerId || activeLayerIdRef.current || activeLayerId;
      const srcIdx = currentLayers.findIndex((l) => l.id === srcId);
      if (srcIdx < 0) return null;

      const srcLayer = currentLayers[srcIdx];
      if (!srcLayer || srcLayer.type !== 'raster' || srcLayer.locked) return null;

      let dstIdx = -1;
      for (let i = srcIdx + 1; i < currentLayers.length; i++) {
        if (currentLayers[i].type === 'raster') {
          dstIdx = i;
          break;
        }
      }
      if (dstIdx < 0) return null;
      const dstLayer = currentLayers[dstIdx];
      if (dstLayer.locked) return null;

      const nextLayers = currentLayers.filter((l) => l.id !== srcLayer.id);
      layersRef.current = nextLayers;
      setLayers(nextLayers);
      setActiveLayerId(dstLayer.id);
      setSelectedLayerIds([dstLayer.id]);

      const docId = activeSessionIdRef.current;
      if (docId) {
        void mergeNativeDown(docId, srcLayer.id).then(() => {
          void requestNativeThumbnails(docId, [dstLayer.id]);
        });
      }
      return { targetId: dstLayer.id, removedId: srcLayer.id };
    },
    [
      activeLayerId,
      activeLayerIdRef,
      activeSessionIdRef,
      layersRef,
      setActiveLayerId,
      setLayers,
      setSelectedLayerIds,
    ]
  );

  const mergeFolder = useCallback(
    (
      targetFolderId?: string,
      customMergedId?: string
    ): {
      mergedLayerId: string;
      removedFolderId: string;
      removedDescendantIds: string[];
    } | null => {
      const currentLayers = layersRef.current;
      const folderId = targetFolderId || activeLayerIdRef.current || activeLayerId;
      const mergePlan = computeMergeFolderLayers(currentLayers, folderId, customMergedId);
      if (!mergePlan) return null;

      const { folder, descendantIds, mergedLayer, nextLayers } = mergePlan;

      for (const remId of [folder.id, ...descendantIds]) {
        const timer = thumbDebounceTimersRef.current.get(remId);
        if (timer) {
          clearTimeout(timer);
          thumbDebounceTimersRef.current.delete(remId);
        }
      }

      layersRef.current = nextLayers;
      setLayers(nextLayers);
      setActiveLayerId(mergedLayer.id);
      setSelectedLayerIds([mergedLayer.id]);

      const docId = activeSessionIdRef.current;
      if (docId) {
        void mergeNativeFolder(docId, folder.id, mergedLayer.id).then(() => {
          void requestNativeThumbnails(docId, [mergedLayer.id]);
        });
      }

      return {
        mergedLayerId: mergedLayer.id,
        removedFolderId: folder.id,
        removedDescendantIds: descendantIds,
      };
    },
    [
      activeLayerId,
      activeLayerIdRef,
      activeSessionIdRef,
      layersRef,
      setActiveLayerId,
      setLayers,
      setSelectedLayerIds,
      thumbDebounceTimersRef,
    ]
  );

  const switchDocumentSession = useCallback(
    (
      documentId: string,
      nextLayers: LayerItem[],
      nextActiveLayerId: string,
      nextDims?: CanvasDimensions
    ) => {
      for (const timer of thumbDebounceTimersRef.current.values()) {
        clearTimeout(timer);
      }
      thumbDebounceTimersRef.current.clear();

      documentStore.setActiveDocument(documentId) ?? documentStore.getOrCreateSession(documentId);
      activeSessionIdRef.current = documentId;
      setLayersSessionId?.(documentId);
      if (nextDims) {
        dimensionsRef.current = nextDims;
      }

      setLayers(nextLayers);
      layersRef.current = nextLayers;
      const resolvedActiveId =
        nextActiveLayerId && nextLayers.some((l) => l.id === nextActiveLayerId)
          ? nextActiveLayerId
          : nextLayers.find((l) => l.type === 'raster')?.id || nextLayers[0]?.id || '';
      void switchNativeDocument(documentId);
      setActiveLayerId(resolvedActiveId);
    },
    [
      activeSessionIdRef,
      dimensionsRef,
      layersRef,
      setActiveLayerId,
      setLayers,
      setLayersSessionId,
      thumbDebounceTimersRef,
    ]
  );

  const resetToNewCanvas = useCallback(
    (
      _dims: CanvasDimensions,
      backgroundColor: string = '#ffffff',
      _mode: CanvasColorMode = 'color',
      defaultToneFrequency: number = 60,
      targetDocumentId?: string,
      canvasTexture?: CanvasTextureSettings | null,
      workingLayerType: 'raster' | 'vector' = 'raster'
    ) => {
      defaultToneFrequencyRef.current = Math.max(
        20,
        Math.min(85, Math.round(defaultToneFrequency || 60))
      );
      dimensionsRef.current = _dims;

      for (const timer of thumbDebounceTimersRef.current.values()) {
        clearTimeout(timer);
      }
      thumbDebounceTimersRef.current.clear();

      const docId = targetDocumentId ?? activeSessionIdRef.current ?? `doc-${Date.now()}`;
      documentStore.setActiveDocument(docId) ?? documentStore.getOrCreateSession(docId);
      activeSessionIdRef.current = docId;
      setLayersSessionId?.(docId);

      const bgId = `layer-bg-${docId}`;
      const topId = `layer-1-${docId}`;
      const normalizedBg = normalizeBackgroundColorValue(backgroundColor) ?? '#ffffff';
      void createNativeDocument({
        docId,
        name: 'Untitled',
        dimensions: _dims,
        colorMode: _mode,
        backgroundHex: normalizedBg,
        defaultToneFrequency: defaultToneFrequencyRef.current,
        canvasTexture: canvasTexture ?? null,
      })
        .then((snap) => {
          if (
            !snap ||
            !Array.isArray(snap.layers) ||
            activeSessionIdRef.current !== docId ||
            (layersSessionIdRef && layersSessionIdRef.current !== docId)
          ) {
            return;
          }
          const bgMeta = snap.layers.find((l) => l && l.id === bgId);
          if (bgMeta?.thumbnailUrl) {
            setLayers((prev) =>
              prev.map((l) => (l.id === bgId ? { ...l, thumbnailUrl: bgMeta.thumbnailUrl! } : l))
            );
          }
          // Bug #14: the engine creates the top working layer as RASTER; sync
          // the notebook's VECTOR type into Rust so `.ink` serialization
          // preserves it (otherwise a save/reload reverts the layer to raster).
          if (workingLayerType === 'vector') {
            void syncNativeLayers(docId, initialLayers).catch(() => {});
          }
        })
        .catch(() => {
          // Ignore transient native bridge creation failures; JS layer state remains valid
        });

      const initialLayers: LayerItem[] = [
        {
          id: topId,
          // Notebook pages default to a Vector working layer (resolution-
          // independent strokes + vector eraser); single-page canvases keep
          // the raster default. The Background layer stays raster in both.
          name: workingLayerType === 'vector' ? 'Vector Layer' : 'Layer 1',
          type: workingLayerType,
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          parentId: null,
          thumbnailUrl: '',
          toneFrequency: defaultToneFrequencyRef.current,
          expressionColor:
            _mode === 'monochrome' ? 'monochrome' : _mode === 'grayscale' ? 'gray' : 'color',
          monoThreshold: 128,
          monoExpressBlack: true,
          monoExpressWhite: true,
        },
        {
          id: bgId,
          name: 'Background',
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: true,
          parentId: null,
          backgroundColor: normalizedBg,
          thumbnailUrl: '',
        },
      ];

      setLayers(initialLayers);
      layersRef.current = initialLayers;
      setActiveLayerId(topId);
      return { layers: initialLayers, activeLayerId: topId };
    },
    [
      activeSessionIdRef,
      defaultToneFrequencyRef,
      dimensionsRef,
      layersRef,
      layersSessionIdRef,
      setActiveLayerId,
      setLayers,
      setLayersSessionId,
      thumbDebounceTimersRef,
    ]
  );

  const clearDocument = useCallback(() => {
    for (const timer of thumbDebounceTimersRef.current.values()) {
      clearTimeout(timer);
    }
    thumbDebounceTimersRef.current.clear();
    activeSessionIdRef.current = null;
    setLayersSessionId?.(null);
    setLayers([]);
    layersRef.current = [];
    setActiveLayerId('');
  }, [
    activeSessionIdRef,
    layersRef,
    setActiveLayerId,
    setLayers,
    setLayersSessionId,
    thumbDebounceTimersRef,
  ]);

  const loadDocument = useCallback(
    (doc: LoadedDocument, targetDocumentId?: string, skipIngest: boolean = false) => {
      for (const timer of thumbDebounceTimersRef.current.values()) {
        clearTimeout(timer);
      }
      thumbDebounceTimersRef.current.clear();

      dimensionsRef.current = doc.dimensions;
      const docId = targetDocumentId ?? activeSessionIdRef.current;
      if (docId) {
        documentStore.setActiveDocument(docId) ?? documentStore.getOrCreateSession(docId);
        activeSessionIdRef.current = docId;
        setLayersSessionId?.(docId);
      } else {
        setLayersSessionId?.(null);
      }

      const topRaster = doc.layers.find((l) => l.type === 'raster');
      const initialActiveId = topRaster ? topRaster.id : doc.layers[0]?.id || '';
      if (!skipIngest && docId) {
        void syncNativeLayers(docId, doc.layers, initialActiveId || null).catch(() => {});
      }

      setLayers(doc.layers);
      layersRef.current = doc.layers;
      setActiveLayerId(initialActiveId);

      // Phase 2: Sync GPU vector meshes for all vector layers on document load.
      if (docId) {
        void syncAllVectorMeshes(docId, doc.layers).catch(() => {});
      }
    },
    [
      activeSessionIdRef,
      dimensionsRef,
      layersRef,
      setActiveLayerId,
      setLayers,
      setLayersSessionId,
      thumbDebounceTimersRef,
    ]
  );

  return {
    clearActiveLayer,
    setBackgroundColor,
    mergeDown,
    mergeFolder,
    switchDocumentSession,
    resetToNewCanvas,
    clearDocument,
    loadDocument,
  };
}
