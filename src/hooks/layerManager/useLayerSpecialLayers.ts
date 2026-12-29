import { useCallback, useRef } from 'react';
import {
  ComicFrame,
  FrameDivideMode,
  LayerItem,
  LayerTreeDelta,
  LayerType,
  TextLayerData,
  TileDelta,
} from '../../types/editor';
import { documentStoreActions, uiStoreActions } from '../../stores';
import { CutGutters, divideFramesInFolder, Point2D } from '../../utils/frameEngine';
import {
  rasterizeNativeLayer,
  syncNativeLayers,
  updateNativeLayer,
} from '../../utils/nativeEngineBridge';
import { commitTextLayer } from '../../utils/vectorLayerRenderer';
import {
  ApplyLayerTreeDeltaResult,
  applyLayerTreeDelta as applyLayerTreeDeltaPure,
  cloneComicFrames,
  cloneLayerItemForHistory,
  createLayerTreeSnapshotDelta,
  getFolderDescendantIds,
} from './layerTreeOps';
import { LayerManagerContext } from './types';
import { useLiveLayers } from './useLiveLayers';
import { t } from '../../i18n';

export interface CreateFrameFolderResult {
  folder: LayerItem;
  childLayer: LayerItem | null;
  layerTreeDelta: LayerTreeDelta;
}

export interface DivideFrameFolderActionResult {
  divided: boolean;
  layerTreeDelta?: LayerTreeDelta;
  tileDeltas?: TileDelta[];
}

export interface FrameFolderUpdate {
  folderId: string;
  frames: ComicFrame[];
}

export interface UpdateFrameFoldersOptions {
  historyLabel: string;
  /** Merges consecutive updates with the same key into one undo step. */
  coalesceKey?: string;
}

export function useLayerSpecialLayers(
  ctx: LayerManagerContext,
  addLayer: (
    type?: LayerType,
    explicitParentId?: string | null,
    customName?: string,
    customId?: string,
    selectNewLayer?: boolean
  ) => LayerItem,
  updateLayerThumbnail: (id: string, immediate?: boolean) => void
) {
  const {
    dimensionsRef,
    activeSessionIdRef,
    thumbDebounceTimersRef,
    setLayers,
    layersRef,
    setActiveLayerId,
    activeLayerIdRef,
    suppressHistoryDepthRef,
    recordLayerHistory,
  } = ctx;

  const { liveDocument } = useLiveLayers(ctx);
  const layersOf = useCallback(
    (docId: string | null) => liveDocument(docId)?.layers ?? [],
    [liveDocument]
  );
  /**
   * Takes back an edit that the engine refused, also in a tab that is no longer the active one.
   * A layer sync queued behind the edit has already sent it, so the layers are sent again.
   */
  const restoreLayer = useCallback(
    (docId: string | null, id: string, content: Partial<LayerItem>) => {
      const layers = layersOf(docId).map((l) => (l.id === id ? { ...l, ...content } : l));
      const isActive = docId === activeSessionIdRef.current;
      if (isActive) {
        layersRef.current = layers;
        setLayers(layers);
      } else {
        documentStoreActions.setDocuments((docs) =>
          docs.map((d) => (d.id === docId ? { ...d, layers } : d))
        );
      }
      if (docId) {
        void syncNativeLayers(docId, layers, isActive ? activeLayerIdRef.current : null).catch(
          (err) => console.warn('[Layers] Sync failed:', err)
        );
      }
    },
    [activeLayerIdRef, activeSessionIdRef, layersOf, layersRef, setLayers]
  );

  /** Text edits on their way, by document and layer, with the last text the engine has stored. */
  const pendingTextRef = useRef(new Map<string, { count: number; stored: LayerItem }>());
  const upsertTextLayer = useCallback(
    (textData: TextLayerData, editingLayerId?: string | null): LayerItem => {
      const dims = dimensionsRef.current;
      const docId = activeSessionIdRef.current;
      const snippet = textData.text.trim().replace(/\s+/g, ' ').slice(0, 22) || t('Text');
      const beforeLayers = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;

      if (editingLayerId) {
        const existing = beforeLayers.find((l) => l.id === editingLayerId);
        if (existing && existing.type === 'text') {
          const updated: LayerItem = {
            ...existing,
            name: snippet,
            textData: { ...textData },
          };
          const nextLayers = beforeLayers.map((l) => (l.id === editingLayerId ? updated : l));
          layersRef.current = nextLayers;
          setLayers(nextLayers);
          const key = `${docId}/${editingLayerId}`;
          const pending = pendingTextRef.current.get(key) ?? { count: 0, stored: existing };
          pending.count += 1;
          pendingTextRef.current.set(key, pending);
          void commitTextLayer(updated, dims, docId)
            .then(() => {
              pending.stored = updated;
              updateLayerThumbnail(editingLayerId, true);
            })
            .catch((err) => {
              console.warn('[Layers] Text edit failed:', err);
              uiStoreActions.showToast(t('The text could not be changed'));
              // A newer edit decides for itself
              const live = layersOf(docId).find((l) => l.id === editingLayerId);
              if (live?.textData !== updated.textData) return;
              const { name, textData: storedText } = pending.stored;
              restoreLayer(docId, editingLayerId, { name, textData: storedText });
            })
            .finally(() => {
              pending.count -= 1;
              if (pending.count === 0) pendingTextRef.current.delete(key);
            });
          return updated;
        }
      }

      suppressHistoryDepthRef.current += 1;
      let created: LayerItem;
      try {
        created = addLayer('text', undefined, snippet, undefined, true);
      } finally {
        suppressHistoryDepthRef.current = Math.max(0, suppressHistoryDepthRef.current - 1);
      }
      const withData: LayerItem = {
        ...created,
        textData: { ...textData },
      };
      const nextLayers = layersRef.current.map((l) =>
        l.id === created.id ? { ...l, textData: { ...textData } } : l
      );
      layersRef.current = nextLayers;
      setLayers(nextLayers);
      if (docId) {
        // Both take their place in the order now, before any later edit of the text
        void Promise.all([
          syncNativeLayers(docId, nextLayers, created.id),
          commitTextLayer(withData, dims, docId),
        ])
          .then(() => updateLayerThumbnail(created.id, true))
          .catch((err) => console.warn('[Layers] Adding text failed:', err));
      } else {
        updateLayerThumbnail(created.id, true);
      }
      recordLayerHistory(
        t('Add Text Layer'),
        created.id,
        createLayerTreeSnapshotDelta(beforeLayers, layersRef.current, beforeActiveLayerId, created.id),
        undefined,
        'text'
      );
      return withData;
    },
    [
      activeLayerIdRef,
      activeSessionIdRef,
      addLayer,
      dimensionsRef,
      layersOf,
      layersRef,
      recordLayerHistory,
      restoreLayer,
      setLayers,
      suppressHistoryDepthRef,
      updateLayerThumbnail,
    ]
  );

  const createFrameFolder = useCallback(
    (
      frames: ComicFrame[],
      customName?: string,
      addInitialChildLayer = true,
      historyLabel?: string
    ): CreateFrameFolderResult => {
      const beforeLayers = layersRef.current;
      const beforeActiveLayerId = activeLayerIdRef.current;
      const activeIdx = beforeLayers.findIndex((l) => l.id === beforeActiveLayerId);
      const currentActiveLayer = activeIdx >= 0 ? beforeLayers[activeIdx] : undefined;
      const insertIndex = activeIdx >= 0 ? activeIdx : 0;
      const insertBeforeLayerId = beforeLayers[insertIndex]?.id ?? null;

      const folderId = `frame-folder-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      let frameCount = 1;
      const enFramePrefix = 'Frame ';
      const locFramePrefix = t('Frame {n}', { n: '' });
      const framePrefixes =
        enFramePrefix === locFramePrefix ? [enFramePrefix] : [locFramePrefix, enFramePrefix];
      for (const l of beforeLayers) {
        if (l.type === 'frame-folder') {
          const matched = framePrefixes.find((p) => l.name.startsWith(p));
          if (matched) {
            const num = parseInt(l.name.slice(matched.length), 10);
            if (!isNaN(num) && num >= frameCount) frameCount = num + 1;
          }
        }
      }

      const expressionColor =
        currentActiveLayer?.expressionColor === 'monochrome'
          ? 'monochrome'
          : currentActiveLayer?.expressionColor === 'gray'
            ? 'gray'
            : 'color';
      const monoThreshold = currentActiveLayer?.monoThreshold ?? 128;
      const monoExpressBlack = currentActiveLayer?.monoExpressBlack ?? true;
      const monoExpressWhite = currentActiveLayer?.monoExpressWhite ?? true;

      const normalizedFrames = frames.map((f) => ({
        ...f,
        layerId: folderId,
        clipChildren: f.clipChildren !== false,
        polygon: f.polygon.map((p) => ({ x: p.x, y: p.y })),
      }));

      const updatedFolder: LayerItem = {
        id: folderId,
        name: customName || t('Frame {n}', { n: frameCount }),
        type: 'frame-folder',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        locked: false,
        collapsed: false,
        parentId: null,
        thumbnailUrl: '',
        expressionColor,
        monoThreshold,
        monoExpressBlack,
        monoExpressWhite,
        comicFrames: normalizedFrames,
      };

      let childLayer: LayerItem | null = null;
      if (addInitialChildLayer) {
        const childId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        childLayer = {
          id: childId,
          name: t('Panel Layer'),
          type: 'raster',
          visible: true,
          opacity: 1,
          blendMode: 'normal',
          locked: false,
          collapsed: false,
          parentId: folderId,
          thumbnailUrl: '',
          expressionColor,
          monoThreshold,
          monoExpressBlack,
          monoExpressWhite,
        };
      }

      const addedLayers = childLayer ? [updatedFolder, childLayer] : [updatedFolder];
      const syncNext = [...beforeLayers];
      syncNext.splice(insertIndex, 0, ...addedLayers);
      layersRef.current = syncNext;

      setLayers((prev) => {
        if (prev.some((l) => l.id === folderId)) return prev;
        const anchorIdx = insertBeforeLayerId
          ? prev.findIndex((l) => l.id === insertBeforeLayerId)
          : -1;
        const targetIdx = anchorIdx >= 0 ? anchorIdx : Math.min(insertIndex, prev.length);
        const next = [...prev];
        next.splice(targetIdx, 0, ...addedLayers);
        layersRef.current = next;
        return next;
      });

      const afterActiveLayerId = childLayer ? childLayer.id : updatedFolder.id;
      setActiveLayerId(afterActiveLayerId);

      const docId = activeSessionIdRef.current;
      if (docId) {
        void syncNativeLayers(docId, syncNext, afterActiveLayerId, {
          recordHistory: Boolean(historyLabel),
          historyLabel,
        });
      }

      const layerTreeDelta: LayerTreeDelta = {
        addedLayers: addedLayers.map((l) => cloneLayerItemForHistory(l)),
        insertBeforeLayerId,
        insertIndex,
        beforeActiveLayerId,
        afterActiveLayerId,
      };

      return { folder: updatedFolder, childLayer, layerTreeDelta };
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, setActiveLayerId, setLayers]
  );

  const divideFrameFolder = useCallback(
    (
      folderId: string,
      cutStart: Point2D,
      cutEnd: Point2D,
      dpi = 600,
      mode: FrameDivideMode = 'same-folder',
      historyLabel?: string,
      gutters?: CutGutters
    ): DivideFrameFolderActionResult => {
      const current = layersRef.current;
      const folderIdx = current.findIndex((l) => l.id === folderId && l.type === 'frame-folder');
      if (folderIdx < 0) return { divided: false };
      const folder = current[folderIdx];
      const frames = folder.comicFrames || [];
      if (frames.length === 0) return { divided: false };

      const result = divideFramesInFolder(frames, cutStart, cutEnd, dpi, mode, gutters);
      if (!result.divided) return { divided: false };

      const beforeFrames = cloneComicFrames(frames);
      const currentActiveId = activeLayerIdRef.current;
      const docId = activeSessionIdRef.current;
      const historyOptions = { recordHistory: Boolean(historyLabel), historyLabel };

      if (mode === 'same-folder' || result.folderGroups.length < 2) {
        const nextFrames = result.frames.map((f) => ({ ...f, layerId: folder.id }));
        const syncNext = current.map((l) =>
          l.id === folder.id ? { ...l, comicFrames: nextFrames } : l
        );
        layersRef.current = syncNext;
        setLayers(syncNext);
        if (docId) {
          void syncNativeLayers(docId, syncNext, currentActiveId, historyOptions);
        }
        return {
          divided: true,
          layerTreeDelta: {
            updatedLayers: [
              {
                layerId: folder.id,
                beforeComicFrames: beforeFrames,
                afterComicFrames: cloneComicFrames(nextFrames),
              },
            ],
            beforeActiveLayerId: currentActiveId,
            afterActiveLayerId: currentActiveId,
          },
        };
      }

      const [group1, group2] = result.folderGroups;
      const newFolderId = `frame-folder-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const group1Frames = group1.map((f) => ({ ...f, layerId: folder.id }));
      const group2Frames = group2.map((f) => ({ ...f, layerId: newFolderId }));
      const updatedFolder1: LayerItem = {
        ...folder,
        comicFrames: group1Frames,
      };
      const newFolder2: LayerItem = {
        ...folder,
        id: newFolderId,
        name: t('{name} B', { name: folder.name }),
        comicFrames: group2Frames,
      };

      // The whole subtree is copied, so layers in nested folders show up in both panels
      const descendantIds = new Set(getFolderDescendantIds(current, folder.id));
      const descendants = current.filter((l) => descendantIds.has(l.id));
      const cloneIds = new Map<string, string>([[folder.id, newFolderId]]);
      const duplicates: Array<[string, string]> = [];
      for (const child of descendants) {
        const cloneId = `${child.type}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        cloneIds.set(child.id, cloneId);
        duplicates.push([child.id, cloneId]);
      }
      const clonedChildren: LayerItem[] = descendants.map((child) => {
        const cloneId = cloneIds.get(child.id)!;
        return {
          ...child,
          id: cloneId,
          parentId: cloneIds.get(child.parentId ?? '') ?? newFolderId,
          comicFrames: child.comicFrames
            ? cloneComicFrames(child.comicFrames).map((f) => ({ ...f, layerId: cloneId }))
            : undefined,
          textData: child.textData ? JSON.parse(JSON.stringify(child.textData)) : undefined,
          vectorStrokes: child.vectorStrokes
            ? JSON.parse(JSON.stringify(child.vectorStrokes))
            : undefined,
        };
      });

      const addedLayers = [newFolder2, ...clonedChildren];
      const syncNext = current.map((l) => (l.id === folder.id ? updatedFolder1 : l));
      syncNext.splice(folderIdx, 0, ...addedLayers);
      layersRef.current = syncNext;
      setLayers(syncNext);

      if (docId) {
        void syncNativeLayers(docId, syncNext, currentActiveId, { ...historyOptions, duplicates });
      }

      return {
        divided: true,
        layerTreeDelta: {
          addedLayers: addedLayers.map((l) => cloneLayerItemForHistory(l)),
          insertBeforeLayerId: folder.id,
          insertIndex: folderIdx,
          updatedLayers: [
            {
              layerId: folder.id,
              beforeComicFrames: beforeFrames,
              afterComicFrames: cloneComicFrames(group1Frames),
            },
          ],
          beforeActiveLayerId: currentActiveId,
          afterActiveLayerId: currentActiveId,
        },
      };
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, setLayers]
  );

  // Replaces the panels of one or more frame folders as a single undo step
  const updateFrameFolders = useCallback(
    (updates: FrameFolderUpdate[], options: UpdateFrameFoldersOptions): boolean => {
      const byId = new Map(updates.map((u) => [u.folderId, u.frames]));
      const current = layersRef.current;
      if (!current.some((l) => l.type === 'frame-folder' && byId.has(l.id))) return false;
      const next = current.map((l) => {
        const frames = l.type === 'frame-folder' ? byId.get(l.id) : undefined;
        return frames ? { ...l, comicFrames: cloneComicFrames(frames) } : l;
      });
      layersRef.current = next;
      setLayers(next);

      const docId = activeSessionIdRef.current;
      if (!docId) return true;
      if (updates.length === 1) {
        void updateNativeLayer(docId, updates[0].folderId, {
          comicFrames: updates[0].frames,
          recordHistory: true,
          historyLabel: options.historyLabel,
          coalesceKey: options.coalesceKey,
        });
      } else {
        void syncNativeLayers(docId, next, activeLayerIdRef.current, {
          recordHistory: true,
          historyLabel: options.historyLabel,
        });
      }
      return true;
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, setLayers]
  );

  const applyLayerTreeDelta = useCallback(
    (delta: LayerTreeDelta, direction: 'undo' | 'redo'): ApplyLayerTreeDeltaResult => {
      const syncResult = applyLayerTreeDeltaPure(
        layersRef.current,
        activeLayerIdRef.current,
        delta,
        direction
      );
      layersRef.current = syncResult.nextLayers;
      setLayers(syncResult.nextLayers);

      for (const delId of syncResult.removedLayerIds) {
        const timer = thumbDebounceTimersRef.current.get(delId);
        if (timer) {
          clearTimeout(timer);
          thumbDebounceTimersRef.current.delete(delId);
        }
      }

      if (syncResult.nextActiveLayerId !== null) {
        setActiveLayerId(syncResult.nextActiveLayerId);
      }

      return syncResult;
    },
    [activeLayerIdRef, layersRef, setActiveLayerId, setLayers, thumbDebounceTimersRef]
  );

  const rasterizeLayer = useCallback(
    (id: string): boolean => {
      const beforeLayers = layersRef.current;
      const target = beforeLayers.find((l) => l.id === id);
      if (!target) return false;
      if (target.type !== 'text' && target.type !== 'vector') {
        return false;
      }

      const docId = activeSessionIdRef.current;
      const nextLayers = beforeLayers.map((l) => {
        if (l.id !== id) return l;
        const { textData: _td, vectorStrokes: _vs, ...rest } = l;
        return {
          ...rest,
          type: 'raster' as const,
        };
      });
      layersRef.current = nextLayers;
      setLayers(nextLayers);

      if (docId) {
        void rasterizeNativeLayer(docId, id).catch((err) => {
          console.warn('[Layers] Rasterizing failed:', err);
          uiStoreActions.showToast(t('The layer could not be rasterized'));
          const { type, textData, vectorStrokes } = target;
          restoreLayer(docId, id, { type, textData, vectorStrokes });
        });
      }
      updateLayerThumbnail(id, true);
      return true;
    },
    [
      activeSessionIdRef,
      layersRef,
      restoreLayer,
      setLayers,
      updateLayerThumbnail,
    ]
  );

  return {
    upsertTextLayer,
    createFrameFolder,
    divideFrameFolder,
    updateFrameFolders,
    applyLayerTreeDelta,
    rasterizeLayer,
  };
}
