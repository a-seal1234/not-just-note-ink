import { useCallback } from 'react';
import { LayerItem, LayerType, isFolderLikeLayer } from '../../types/editor';
import {
  addNativeLayer,
  deleteNativeLayer,
  duplicateNativeLayer,
  reorderNativeLayers,
  syncNativeLayers,
  updateNativeLayer,
} from '../../utils/nativeEngineBridge';
import {
  computeBatchDeleteLayers,
  computeBatchReorderLayers,
  computeGroupLayers,
  computeMoveLayerStep,
  createLayerTreeSnapshotDelta,
} from './layerTreeOps';
import { LayerManagerContext } from './types';
import { t } from '../../i18n';
import { clearVectorMeshesForLayers } from '../../utils/vectorMeshSync';

export function useLayerCrud(ctx: LayerManagerContext) {
  const {
    activeSessionIdRef,
    thumbDebounceTimersRef,
    layers,
    setLayers,
    layersRef,
    setActiveLayerId,
    activeLayerIdRef,
    setSelectedLayerIds,
    selectedLayerIdsRef,
    recordLayerHistory,
  } = ctx;

  const addLayer = useCallback(
    (
      type: LayerType = 'raster',
      explicitParentId?: string | null,
      customName?: string,
      customId?: string,
      selectNewLayer: boolean = true
    ): LayerItem => {
      const id = customId || `${type}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const beforeLayers = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;
      const currentActiveIdx = beforeLayers.findIndex((l) => l.id === beforeActiveLayerId);
      const currentActiveLayer = beforeLayers[currentActiveIdx];

      let initialParentId: string | null = null;
      if (explicitParentId !== undefined) {
        initialParentId = explicitParentId;
      } else if (currentActiveLayer) {
        initialParentId = isFolderLikeLayer(currentActiveLayer)
          ? currentActiveLayer.id
          : currentActiveLayer.parentId;
      }

      const resolveLayerName = (list: LayerItem[]) => {
        if (customName) return customName;
        let count = 1;
        const keyMap: Record<LayerType, string> = {
          folder: 'Folder {n}',
          'frame-folder': 'Frame {n}',
          vector: 'Vector {n}',
          frame: 'Frame {n}',
          text: 'Text {n}',
          adjustment: 'Adjustment {n}',
          raster: 'Layer {n}',
          'pdf-linked': 'PDF Page {n}',
        };
        const templateKey = keyMap[type] ?? 'Layer {n}';
        const enPrefix = templateKey.replace('{n}', '');
        const locPrefix = t(templateKey, { n: '' });
        const prefixes = enPrefix === locPrefix ? [enPrefix] : [locPrefix, enPrefix];
        list.forEach((l) => {
          if (l.type === type) {
            const matched = prefixes.find((p) => l.name.startsWith(p));
            if (matched) {
              const num = parseInt(l.name.slice(matched.length), 10);
              if (!isNaN(num) && num >= count) {
                count = num + 1;
              }
            }
          }
        });
        return t(templateKey, { n: count });
      };

      const createdLayer: LayerItem = {
        id,
        name: resolveLayerName(beforeLayers),
        type,
        visible: true,
        opacity: 1,
        blendMode: type === 'folder' ? 'pass-through' : 'normal',
        locked: false,
        collapsed: false,
        parentId: initialParentId,
        thumbnailUrl: '',
        expressionColor:
          currentActiveLayer?.expressionColor === 'monochrome'
            ? 'monochrome'
            : currentActiveLayer?.expressionColor === 'gray'
              ? 'gray'
              : 'color',
        monoThreshold: currentActiveLayer?.monoThreshold ?? 128,
        monoExpressBlack: currentActiveLayer?.monoExpressBlack ?? true,
        monoExpressWhite: currentActiveLayer?.monoExpressWhite ?? true,
        // Without a list the layer would count as pixel-only, see isPixelOnlyVectorLayer
        ...(type === 'vector' ? { vectorStrokes: [] } : {}),
      };

      let nextLayers = beforeLayers;
      const insertIndex =
        currentActiveIdx >= 0
          ? currentActiveLayer &&
            isFolderLikeLayer(currentActiveLayer) &&
            initialParentId === currentActiveLayer.id
            ? currentActiveIdx + 1
            : currentActiveIdx
          : 0;
      if (!beforeLayers.some((l) => l.id === id)) {
        nextLayers = [...beforeLayers];
        nextLayers.splice(insertIndex, 0, createdLayer);
        layersRef.current = nextLayers;
        setLayers(nextLayers);
      }

      const docId = activeSessionIdRef.current;
      if (docId && nextLayers !== beforeLayers) {
        void addNativeLayer(docId, createdLayer, insertIndex, true);
      }

      if (selectNewLayer) {
        setActiveLayerId(id);
      }

      return createdLayer;
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, setActiveLayerId, setLayers]
  );

  const duplicateLayer = useCallback(
    (id: string) => {
      const prev = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;
      const sourceIdx = prev.findIndex((l) => l.id === id);
      if (sourceIdx < 0) return;

      const docId = activeSessionIdRef.current;
      const source = prev[sourceIdx];

      if (!isFolderLikeLayer(source)) {
        const newId = `${source.type}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        const cloned: LayerItem = {
          ...source,
          id: newId,
          name: t('{name} Copy', { name: source.name }),
          vectorStrokes: source.vectorStrokes
            ? JSON.parse(JSON.stringify(source.vectorStrokes))
            : undefined,
          comicFrames: source.comicFrames
            ? JSON.parse(JSON.stringify(source.comicFrames))
            : undefined,
          textData: source.textData ? JSON.parse(JSON.stringify(source.textData)) : undefined,
          adjustmentData: source.adjustmentData
            ? JSON.parse(JSON.stringify(source.adjustmentData))
            : undefined,
          styles: source.styles ? JSON.parse(JSON.stringify(source.styles)) : undefined,
        };
        const nextLayers = [...prev];
        nextLayers.splice(sourceIdx, 0, cloned);
        layersRef.current = nextLayers;
        setLayers(nextLayers);
        setActiveLayerId(newId);
        if (docId) {
          void duplicateNativeLayer(docId, source.id, newId, true);
        }
        return;
      }

      // Folder subtree clone: O(1) Rust CoW duplication for every child layer
      const clonedItems: LayerItem[] = [];
      const duplicates: Array<[string, string]> = [];
      const cloneSubtree = (
        folder: LayerItem,
        targetParentId: string | null,
        isRootFolder: boolean
      ) => {
        const folderNewId = `${folder.type}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        const folderCopy: LayerItem = {
          ...folder,
          id: folderNewId,
          name: isRootFolder ? t('{name} Copy', { name: folder.name }) : folder.name,
          parentId: targetParentId,
          comicFrames: folder.comicFrames
            ? JSON.parse(JSON.stringify(folder.comicFrames))
            : undefined,
        };
        clonedItems.push(folderCopy);
        const directChildren = prev.filter((l) => l.parentId === folder.id);
        for (const child of directChildren) {
          if (isFolderLikeLayer(child)) {
            cloneSubtree(child, folderCopy.id, false);
          } else {
            const childNewId = `${child.type}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
            duplicates.push([child.id, childNewId]);
            clonedItems.push({
              ...child,
              id: childNewId,
              name: t('{name} Copy', { name: child.name }),
              parentId: folderCopy.id,
              vectorStrokes: child.vectorStrokes
                ? JSON.parse(JSON.stringify(child.vectorStrokes))
                : undefined,
              textData: child.textData ? JSON.parse(JSON.stringify(child.textData)) : undefined,
              adjustmentData: child.adjustmentData
                ? JSON.parse(JSON.stringify(child.adjustmentData))
                : undefined,
              styles: child.styles ? JSON.parse(JSON.stringify(child.styles)) : undefined,
            });
          }
        }
      };

      cloneSubtree(source, source.parentId, true);
      const nextLayers = [...prev];
      nextLayers.splice(sourceIdx, 0, ...clonedItems);
      const nextActiveId = clonedItems[0]?.id ?? beforeActiveLayerId;
      layersRef.current = nextLayers;
      setLayers(nextLayers);
      setActiveLayerId(nextActiveId);
      if (docId) {
        // One call, so that no other change of the layers gets in between
        void syncNativeLayers(docId, nextLayers, nextActiveId, { duplicates }).catch((err) =>
          console.warn('[Layers] Duplicating a folder failed:', err)
        );
      }
      recordLayerHistory(
        t('Duplicate Layer'),
        nextActiveId,
        createLayerTreeSnapshotDelta(prev, nextLayers, beforeActiveLayerId, nextActiveId),
        undefined,
        'layer'
      );
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, recordLayerHistory, setActiveLayerId, setLayers]
  );

  const deleteLayer = useCallback(
    (id: string) => {
      const prev = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;
      const res = computeBatchDeleteLayers(prev, [id], beforeActiveLayerId);
      if (res.deletedIds.length === 0) return;

      for (const delId of res.deletedIds) {
        const timer = thumbDebounceTimersRef.current.get(delId);
        if (timer) {
          clearTimeout(timer);
          thumbDebounceTimersRef.current.delete(delId);
        }
      }

      layersRef.current = res.nextLayers;
      setLayers(res.nextLayers);
      let nextActiveForNative = beforeActiveLayerId;
      if (res.deletedIds.includes(beforeActiveLayerId)) {
        nextActiveForNative = res.nextActiveId;
        setActiveLayerId(res.nextActiveId);
      } else {
        setSelectedLayerIds((prevSelected) =>
          prevSelected.filter((sid) => !res.deletedIds.includes(sid))
        );
      }
      const docId = activeSessionIdRef.current;
      if (docId) {
        const deletedTarget = prev.find((l) => l.id === id);
        const targetWasFolder = isFolderLikeLayer(deletedTarget);
        const preservedDescendant =
          targetWasFolder &&
          res.nextLayers.some((l) => {
            const old = prev.find((p) => p.id === l.id);
            return old && old.parentId !== l.parentId;
          });
        if (preservedDescendant) {
          void syncNativeLayers(docId, res.nextLayers, nextActiveForNative, {
            recordHistory: true,
            historyLabel: t('Delete Layer'),
          }).catch(() => {});
        } else {
          void deleteNativeLayer(docId, id, true).catch(() => {});
        }
        // Phase 2: Clear GPU vector meshes for deleted layers.
        void clearVectorMeshesForLayers(docId, res.deletedIds).catch(() => {});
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

  const deleteSelectedLayers = useCallback(() => {
    const prev = layersRef.current;
    const beforeActiveLayerId = activeLayerIdRef.current;
    const res = computeBatchDeleteLayers(prev, selectedLayerIdsRef.current, beforeActiveLayerId);
    if (res.deletedIds.length === 0) return;

    for (const delId of res.deletedIds) {
      const timer = thumbDebounceTimersRef.current.get(delId);
      if (timer) {
        clearTimeout(timer);
        thumbDebounceTimersRef.current.delete(delId);
      }
    }

    layersRef.current = res.nextLayers;
    setLayers(res.nextLayers);
    setActiveLayerId(res.nextActiveId);
    const docId = activeSessionIdRef.current;
    if (docId) {
      void syncNativeLayers(docId, res.nextLayers, res.nextActiveId, {
        recordHistory: true,
        historyLabel: t('Delete Layers'),
      }).catch(() => {});
    }
  }, [
    activeLayerIdRef,
    activeSessionIdRef,
    layersRef,
    selectedLayerIdsRef,
    setActiveLayerId,
    setLayers,
    thumbDebounceTimersRef,
  ]);

  const groupSelectedLayers = useCallback(() => {
    const prev = layersRef.current;
    const beforeActiveLayerId = activeLayerIdRef.current;
    const res = computeGroupLayers(prev, selectedLayerIdsRef.current, beforeActiveLayerId);
    if (!res) return;

    layersRef.current = res.nextLayers;
    setLayers(res.nextLayers);
    setActiveLayerId(res.newFolder.id);
    const docId = activeSessionIdRef.current;
    if (docId) {
      void syncNativeLayers(docId, res.nextLayers, res.newFolder.id, {
        recordHistory: true,
        historyLabel: t('Group Layers'),
      }).catch(() => {});
    }
  }, [activeLayerIdRef, activeSessionIdRef, layersRef, selectedLayerIdsRef, setActiveLayerId, setLayers]);

  const renameLayer = useCallback(
    (id: string, newName: string) => {
      const trimmed = newName.trim();
      if (!trimmed) return;
      const prev = layersRef.current;
      const target = prev.find((l) => l.id === id);
      if (!target || target.name === trimmed) return;

      const next = prev.map((l) => (l.id === id ? { ...l, name: trimmed } : l));
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void updateNativeLayer(docId, id, {
          name: trimmed,
          recordHistory: true,
          historyLabel: t('Rename Layer'),
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  const moveLayer = useCallback(
    (id: string, direction: 'up' | 'down') => {
      const prev = layersRef.current;
      // Sibling-aware step: stays inside its folder and moves folders together with their contents
      const next = computeMoveLayerStep(prev, id, direction);
      if (!next) return;
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void reorderNativeLayers(docId, next.map((l) => l.id), undefined, true);
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  const moveLayerToFolder = useCallback(
    (id: string, targetFolderId: string | null) => {
      const prev = layersRef.current;
      const item = prev.find((l) => l.id === id);
      if (!item || item.id === targetFolderId || item.parentId === targetFolderId) return;

      if (isFolderLikeLayer(item) && targetFolderId) {
        let curr: LayerItem | undefined = prev.find((l) => l.id === targetFolderId);
        while (curr) {
          if (curr.id === id) return;
          curr = prev.find((l) => l.id === curr?.parentId);
        }
      }

      const next = prev.map((l) => (l.id === id ? { ...l, parentId: targetFolderId } : l));
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void updateNativeLayer(docId, id, {
          parentId: targetFolderId,
          recordHistory: true,
          historyLabel: t('Move Layer to Folder'),
        });
      }
    },
    [activeSessionIdRef, layersRef, setLayers]
  );

  const reorderLayers = useCallback(
    (draggedId: string, targetId: string, position: 'above' | 'below' | 'inside') => {
      const prev = layersRef.current;
      const next = computeBatchReorderLayers(
        prev,
        selectedLayerIdsRef.current,
        draggedId,
        targetId,
        position
      );
      if (next === prev) return;
      layersRef.current = next;
      setLayers(next);
      const docId = activeSessionIdRef.current;
      if (docId) {
        const parentOverrides: Record<string, string | null> = {};
        for (const l of next) {
          parentOverrides[l.id] = l.parentId ?? null;
        }
        void reorderNativeLayers(docId, next.map((l) => l.id), parentOverrides, true);
      }
    },
    [activeSessionIdRef, layersRef, selectedLayerIdsRef, setLayers]
  );

  const moveSelectedLayers = useCallback(
    (targetParentId: string | null, targetIndex?: number) => {
      const prev = layersRef.current;
      const selectedIds =
        selectedLayerIdsRef.current.length > 0
          ? selectedLayerIdsRef.current
          : activeLayerIdRef.current
            ? [activeLayerIdRef.current]
            : [];
      if (selectedIds.length === 0) return;

      const getDescendantIds = (parentId: string): string[] => {
        const ids: string[] = [];
        for (const item of prev) {
          if (item.parentId === parentId) {
            ids.push(item.id);
            ids.push(...getDescendantIds(item.id));
          }
        }
        return ids;
      };

      const movingIds = new Set<string>();
      for (const id of selectedIds) {
        movingIds.add(id);
        const item = prev.find((l) => l.id === id);
        if (isFolderLikeLayer(item)) {
          getDescendantIds(id).forEach((descId) => movingIds.add(descId));
        }
      }

      if (targetParentId && movingIds.has(targetParentId)) return;

      const movingItems = prev
        .filter((l) => movingIds.has(l.id))
        .map((l) => {
          if (!l.parentId || !movingIds.has(l.parentId)) {
            return { ...l, parentId: targetParentId };
          }
          return l;
        });

      const remaining = prev.filter((l) => !movingIds.has(l.id));
      let insertIdx = remaining.length;
      if (typeof targetIndex === 'number') {
        insertIdx = Math.max(0, Math.min(remaining.length, targetIndex));
      } else if (targetParentId) {
        const parentIdx = remaining.findIndex((l) => l.id === targetParentId);
        insertIdx = parentIdx >= 0 ? parentIdx + 1 : remaining.length;
      }

      remaining.splice(insertIdx, 0, ...movingItems);
      layersRef.current = remaining;
      setLayers(remaining);
      const docId = activeSessionIdRef.current;
      if (docId) {
        const parentOverrides: Record<string, string | null> = {};
        for (const l of remaining) {
          parentOverrides[l.id] = l.parentId ?? null;
        }
        void reorderNativeLayers(docId, remaining.map((l) => l.id), parentOverrides, true);
      }
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, selectedLayerIdsRef, setLayers]
  );

  const getEffectiveOpacity = useCallback(
    (layer: LayerItem): number => {
      if (!layer.parentId) return layer.opacity;
      const parent = layers.find((l) => l.id === layer.parentId);
      if (!parent) return layer.opacity;
      return layer.opacity * getEffectiveOpacity(parent);
    },
    [layers]
  );

  const isLayerEffectivelyVisible = useCallback(
    (layer: LayerItem): boolean => {
      if (!layer.visible) return false;
      if (!layer.parentId) return true;
      const parent = layers.find((l) => l.id === layer.parentId);
      if (!parent) return true;
      return isLayerEffectivelyVisible(parent);
    },
    [layers]
  );

  return {
    addLayer,
    duplicateLayer,
    deleteLayer,
    deleteSelectedLayers,
    groupSelectedLayers,
    renameLayer,
    moveLayer,
    moveLayerToFolder,
    reorderLayers,
    moveSelectedLayers,
    getEffectiveOpacity,
    isLayerEffectivelyVisible,
  };
}
