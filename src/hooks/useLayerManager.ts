import { useState, useRef, useCallback, useEffect } from 'react';
import {
  CanvasDimensions,
  HistoryActionType,
  LayerItem,
  LayerTreeDelta,
  TileDelta,
} from '../types/editor';
import { recoveryService } from '../services/recoveryService';
import { documentStoreActions } from '../stores';
import {
  setNativeActiveLayer,
  subscribeNativeThumbnails,
  syncNativeLayers,
} from '../utils/nativeEngineBridge';
import {
  SoloLayerState,
  computeRestoreSolo,
  computeSoloToggle,
  hasSameVisibility,
} from '../utils/layerOrganization';
import { computeLayerSelection } from './layerManager/layerTreeOps';
import { LayerManagerContext, UseLayerManagerProps } from './layerManager/types';
import { useLayerCanvasRegistry } from './layerManager/useLayerCanvasRegistry';
import { useLayerCrud } from './layerManager/useLayerCrud';
import { useLayerCollabSync } from './layerManager/useLayerCollabSync';
import { useLayerPropertiesAndMasks } from './layerManager/useLayerPropertiesAndMasks';
import { useLayerEffects } from './layerManager/useLayerEffects';
import { useLayerDocumentOps } from './layerManager/useLayerDocumentOps';
import { useLayerResize } from './layerManager/useLayerResize';
import { useLayerClipboard } from './layerManager/useLayerClipboard';
import { useLayerSpecialLayers } from './layerManager/useLayerSpecialLayers';
import { useNotebookPageSwitch } from './layerManager/useNotebookPageSwitch';

export {
  isBackgroundLayerId,
  getNextCollabLayerName,
  computeLayerSelection,
  isLayerEffectivelyLocked,
  hasLockedAncestor,
  hasLockedDescendant,
  isLayerProtectedFromDelete,
  getEffectiveLockReason,
  getDeleteLockReason,
  areDeleteTargetsBlockedByLock,
  type DeleteLockReason,
  computeBatchDeleteLayers,
  computeGroupLayers,
  getFolderDescendantIds,
  computeMergeFolderLayers,
  computeBatchReorderLayers,
  computeMoveLayerToFolder,
  normalizeLayerTreeOrder,
  resolveLayerDropTarget,
  type ResolvedLayerDropTarget,
  computeBatchVisibility,
  computeBatchLock,
  applyLayerTreeDelta,
  createLayerTreeSnapshotDelta,
} from './layerManager/layerTreeOps';

export function useLayerManager({
  dimensions: _dimensions,
  activeSessionId,
  pushHistoryStepRef,
}: UseLayerManagerProps) {
  const dimensionsRef = useRef<CanvasDimensions>(_dimensions);
  dimensionsRef.current = _dimensions;

  const activeSessionIdRef = useRef<string | null>(activeSessionId ?? null);
  if (activeSessionId !== undefined && activeSessionId !== activeSessionIdRef.current) {
    activeSessionIdRef.current = activeSessionId;
  }

  const defaultToneFrequencyRef = useRef<number>(60);
  const thumbDebounceTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const [layers, setLayers] = useState<LayerItem[]>([]);
  const [layersSessionId, setLayersSessionIdState] = useState<string | null>(
    activeSessionId ?? null
  );
  const layersSessionIdRef = useRef<string | null>(layersSessionId);
  const setLayersSessionId = useCallback((docId: string | null) => {
    layersSessionIdRef.current = docId;
    setLayersSessionIdState(docId);
  }, []);
  const [activeLayerId, setActiveLayerIdState] = useState<string>('');
  const [selectedLayerIds, setSelectedLayerIdsState] = useState<string[]>([]);
  const [soloLayerId, setSoloLayerId] = useState<string | null>(null);
  const soloStatesBySessionRef = useRef<Map<string, SoloLayerState>>(new Map());
  const activeLayerIdRef = useRef<string>(activeLayerId);
  activeLayerIdRef.current = activeLayerId;
  const selectedLayerIdsRef = useRef<string[]>(selectedLayerIds);
  selectedLayerIdsRef.current = selectedLayerIds;
  const selectionPivotIdRef = useRef<string>('');
  const layersRef = useRef(layers);
  layersRef.current = layers;

  // Subscribe to async 64x64 layer & mask PNG thumbnails rendered on Rust Rayon workers
  useEffect(() => {
    return subscribeNativeThumbnails((ev) => {
      if (
        !activeSessionIdRef.current ||
        ev.docId !== activeSessionIdRef.current ||
        (layersSessionIdRef.current !== null && ev.docId !== layersSessionIdRef.current)
      ) {
        return;
      }
      if (!ev.updates || ev.updates.length === 0) return;
      const updateMap = new Map(ev.updates.map((u) => [u.layerId, u]));
      setLayers((prev) => {
        let changed = false;
        const next = prev.map((l) => {
          const u = updateMap.get(l.id);
          if (!u) return l;
          const nextThumb = u.thumbnailUrl !== undefined ? u.thumbnailUrl : l.thumbnailUrl;
          const nextMaskThumb =
            u.maskThumbnailUrl !== undefined ? u.maskThumbnailUrl : l.maskThumbnailUrl;
          if (nextThumb === l.thumbnailUrl && nextMaskThumb === l.maskThumbnailUrl) return l;
          changed = true;
          return {
            ...l,
            thumbnailUrl: nextThumb,
            maskThumbnailUrl: nextMaskThumb,
          };
        });
        if (changed) {
          layersRef.current = next;
          return next;
        }
        return prev;
      });
    });
  }, []);

  // Track structural layer mutations for dirty indicator & recovery metadata
  const isInitialLayerMount = useRef(true);
  const lastLoggedLayersSigRef = useRef<string>('');
  const lastDirtyStructRef = useRef<{ sessionId: string | null; sig: string }>({
    sessionId: null,
    sig: '',
  });
  useEffect(() => {
    if (isInitialLayerMount.current) {
      isInitialLayerMount.current = false;
      return;
    }
    if (!activeSessionId) {
      lastDirtyStructRef.current = { sessionId: null, sig: '' };
      return;
    }
    // Isolation guard: never mark `activeSessionId` dirty or log recovery mutations if
    // the current `layers` array still belongs to a different/transitioning document.
    if (layersSessionId !== activeSessionId) {
      return;
    }
    const sId = activeSessionId || recoveryService.getCurrentSessionId();
    if (sId && layers.length > 0) {
      const structSig = layers
        .map(
          (l) =>
            `${l.id}:${l.name}:${l.visible ? 1 : 0}:${l.opacity}:${l.blendMode}:${l.locked ? 1 : 0}:${l.clipped ? 1 : 0}:${l.alphaLocked ? 1 : 0}:${l.colorLabel || ''}:${l.backgroundColor || ''}:${l.parentId || ''}:${l.expressionColor || ''}:${l.toneEnabled ? 1 : 0}:${l.hasMask || l.maskCanvas ? 1 : 0}:${l.maskEnabled === false ? 0 : 1}:${l.maskLinked === false ? 0 : 1}`
        )
        .join(';');

      if (lastDirtyStructRef.current.sessionId !== activeSessionId) {
        lastDirtyStructRef.current = { sessionId: activeSessionId, sig: structSig };
      } else if (
        lastDirtyStructRef.current.sig &&
        lastDirtyStructRef.current.sig !== structSig
      ) {
        lastDirtyStructRef.current = { sessionId: activeSessionId, sig: structSig };
        documentStoreActions.markDocumentDirty(activeSessionId, true);
      }

      const sig = `${activeLayerId}|${structSig}`;
      if (sig === lastLoggedLayersSigRef.current) return;
      lastLoggedLayersSigRef.current = sig;
      recoveryService.logLayerMutation(sId, 'update', layers, activeLayerId);
    }
  }, [layers, layersSessionId, activeSessionId, activeLayerId]);

  const setSelectedLayerIds = useCallback((ids: string[] | ((prev: string[]) => string[])) => {
    setSelectedLayerIdsState((prev) => {
      const next = typeof ids === 'function' ? ids(prev) : ids;
      selectedLayerIdsRef.current = next;
      return next;
    });
  }, []);

  const setActiveLayerId = useCallback(
    (id: string) => {
      setActiveLayerIdState(id);
      activeLayerIdRef.current = id;
      selectionPivotIdRef.current = id;
      if (id) {
        setSelectedLayerIds([id]);
      } else {
        setSelectedLayerIds([]);
      }
      const docId = activeSessionIdRef.current;
      if (docId) {
        void setNativeActiveLayer(docId, id || null);
      }
    },
    [setSelectedLayerIds]
  );

  const toggleLayerSelection = useCallback(
    (id: string, isShift: boolean, isCtrl: boolean) => {
      const res = computeLayerSelection(
        layersRef.current,
        selectedLayerIdsRef.current,
        activeLayerIdRef.current,
        selectionPivotIdRef.current,
        id,
        isShift,
        isCtrl
      );
      selectionPivotIdRef.current = res.nextPivotId;
      setActiveLayerIdState(res.nextActiveId);
      activeLayerIdRef.current = res.nextActiveId;
      setSelectedLayerIds(res.nextSelectedIds);
      const docId = activeSessionIdRef.current;
      if (docId) {
        void setNativeActiveLayer(docId, res.nextActiveId || null);
      }
    },
    [setSelectedLayerIds]
  );

  const suppressHistoryDepthRef = useRef<number>(0);

  const recordLayerHistory = useCallback(
    (
      label: string,
      targetLayerId: string,
      layerTreeDelta?: LayerTreeDelta,
      tileDeltas?: TileDelta[],
      actionType: HistoryActionType = 'layer'
    ) => {
      if (suppressHistoryDepthRef.current > 0) return;
      const pushFn = pushHistoryStepRef?.current;
      if (!pushFn) return;
      if (!layerTreeDelta && (!tileDeltas || tileDeltas.length === 0)) return;
      pushFn(
        actionType,
        label,
        null,
        null,
        targetLayerId,
        undefined,
        tileDeltas && tileDeltas.length > 0 ? tileDeltas : undefined,
        undefined,
        undefined,
        undefined,
        false,
        layerTreeDelta
      );
    },
    [pushHistoryStepRef]
  );

  const runWithoutLayerHistory = useCallback(<T,>(fn: () => T): T => {
    suppressHistoryDepthRef.current += 1;
    try {
      return fn();
    } finally {
      suppressHistoryDepthRef.current = Math.max(0, suppressHistoryDepthRef.current - 1);
    }
  }, []);

  const ctx: LayerManagerContext = {
    dimensions: _dimensions,
    dimensionsRef,
    activeSessionIdRef,
    layersSessionIdRef,
    setLayersSessionId,
    defaultToneFrequencyRef,
    thumbDebounceTimersRef,
    layers,
    setLayers,
    layersRef,
    activeLayerId,
    setActiveLayerId,
    activeLayerIdRef,
    selectedLayerIds,
    setSelectedLayerIds,
    selectedLayerIdsRef,
    suppressHistoryDepthRef,
    recordLayerHistory,
  };

  const canvasRegistry = useLayerCanvasRegistry(ctx);
  const crud = useLayerCrud(ctx);
  const collabSync = useLayerCollabSync(ctx, canvasRegistry.updateLayerThumbnail);
  const propertiesAndMasks = useLayerPropertiesAndMasks(ctx, canvasRegistry);
  const effects = useLayerEffects(ctx, canvasRegistry);
  const documentOps = useLayerDocumentOps(ctx, canvasRegistry);
  const resize = useLayerResize(ctx);
  const clipboard = useLayerClipboard(ctx);
  const specialLayers = useLayerSpecialLayers(
    ctx,
    crud.addLayer,
    canvasRegistry.updateLayerThumbnail
  );
  // TASK-214 — notebook page switching: engine-side persist/restore driven
  // by DocumentTab.notebook.activePageIndex (effect-only, no return value).
  useNotebookPageSwitch(ctx);

  useEffect(() => {
    const key = activeSessionId || '__default__';
    const currentSolo = soloStatesBySessionRef.current.get(key) ?? null;
    if (currentSolo && !layers.some((l) => l.id === currentSolo.layerId)) {
      soloStatesBySessionRef.current.delete(key);
      setSoloLayerId(null);
    } else {
      setSoloLayerId(currentSolo?.layerId ?? null);
    }
  }, [activeSessionId, layers]);

  const toggleSoloLayer = useCallback(
    (id: string) => {
      const key = activeSessionIdRef.current || '__default__';
      const currentSolo = soloStatesBySessionRef.current.get(key) ?? null;
      const prevLayers = layersRef.current;
      const result = computeSoloToggle(prevLayers, id, currentSolo);
      if (result.action === 'noop') return;

      if (result.nextSolo) {
        soloStatesBySessionRef.current.set(key, result.nextSolo);
      } else {
        soloStatesBySessionRef.current.delete(key);
      }
      setSoloLayerId(result.nextSolo?.layerId ?? null);
      layersRef.current = result.nextLayers;
      setLayers(result.nextLayers);
      if (activeSessionIdRef.current) {
        void syncNativeLayers(
          activeSessionIdRef.current,
          result.nextLayers,
          activeLayerIdRef.current
        );
      }
    },
    [activeLayerIdRef, activeSessionIdRef, layersRef, setLayers]
  );

  const exitSoloLayer = useCallback(() => {
    const key = activeSessionIdRef.current || '__default__';
    const currentSolo = soloStatesBySessionRef.current.get(key) ?? null;
    if (!currentSolo) return;
    const prevLayers = layersRef.current;
    const result = computeRestoreSolo(prevLayers, currentSolo);
    soloStatesBySessionRef.current.delete(key);
    setSoloLayerId(null);
    if (result.nextLayers !== prevLayers) {
      layersRef.current = result.nextLayers;
      setLayers(result.nextLayers);
      if (activeSessionIdRef.current) {
        void syncNativeLayers(
          activeSessionIdRef.current,
          result.nextLayers,
          activeLayerIdRef.current
        );
      }
    }
  }, [activeLayerIdRef, activeSessionIdRef, layersRef, setLayers]);

  const applyLayerTreeDeltaWithSoloSync = useCallback<typeof specialLayers.applyLayerTreeDelta>(
    (delta, direction) => {
      const key = activeSessionIdRef.current || '__default__';
      if (
        soloStatesBySessionRef.current.has(key) &&
        !hasSameVisibility(delta.beforeLayers, delta.afterLayers)
      ) {
        soloStatesBySessionRef.current.delete(key);
        setSoloLayerId(null);
      }
      return specialLayers.applyLayerTreeDelta(delta, direction);
    },
    [activeSessionIdRef, specialLayers]
  );

  const activeLayer = layers.find((l) => l.id === activeLayerId) || layers[0];

  return {
    layers,
    layersRef,
    layersSessionId,
    setLayers,
    activeLayerId,
    setActiveLayerId,
    selectedLayerIds,
    setSelectedLayerIds,
    toggleLayerSelection,
    deleteSelectedLayers: crud.deleteSelectedLayers,
    groupSelectedLayers: crud.groupSelectedLayers,
    moveSelectedLayers: crud.moveSelectedLayers,
    activeLayer,
    toggleTone: effects.toggleTone,
    setToneSettings: effects.setToneSettings,
    toggleLayerColor: effects.toggleLayerColor,
    setLayerColor: effects.setLayerColor,
    setLayerSubColor: effects.setLayerSubColor,
    setLayerExpressionColor: effects.setLayerExpressionColor,
    setLayerMonoThreshold: effects.setLayerMonoThreshold,
    setLayerMonoExpressMode: effects.setLayerMonoExpressMode,
    applyExpressionColorOfPreview: effects.applyExpressionColorOfPreview,
    applyLayerColorPermanently: effects.applyLayerColorPermanently,
    convertLayer: effects.convertLayer,
    updateLayerThumbnail: canvasRegistry.updateLayerThumbnail,
    addLayer: crud.addLayer,
    addRemoteLayer: collabSync.addRemoteLayer,
    deleteRemoteLayer: collabSync.deleteRemoteLayer,
    applyRemoteLayerUpdate: collabSync.applyRemoteLayerUpdate,
    applyRemoteLayerTree: collabSync.applyRemoteLayerTree,
    applyRemoteMaskData: collabSync.applyRemoteMaskData,
    syncRemoteDocument: collabSync.syncRemoteDocument,
    duplicateLayer: crud.duplicateLayer,
    deleteLayer: crud.deleteLayer,
    copyLayer: clipboard.copyLayer,
    copySelectionToClipboard: clipboard.copySelectionToClipboard,
    markSelectionCopied: clipboard.markSelectionCopied,
    pasteLayer: clipboard.pasteLayer,
    adoptEngineLayer: clipboard.adoptEngineLayer,
    pasteLayerFromCanvas: clipboard.pasteLayerFromCanvas,
    fillScreentoneSelection: clipboard.fillScreentoneSelection,
    importImageFileAsLayer: clipboard.importImageFileAsLayer,
    importSvgFileAsVectorLayer: clipboard.importSvgFileAsVectorLayer,
    pasteLayerFromFile: clipboard.pasteLayerFromFile,
    resizeCanvas: resize.resizeCanvas,
    moveLayerContents: resize.moveLayerContents,
    toggleVisibility: propertiesAndMasks.toggleVisibility,
    soloLayerId,
    toggleSoloLayer,
    exitSoloLayer,
    setLayerColorLabel: propertiesAndMasks.setLayerColorLabel,
    setOpacity: propertiesAndMasks.setOpacity,
    setBlendMode: propertiesAndMasks.setBlendMode,
    toggleLock: propertiesAndMasks.toggleLock,
    toggleAlphaLock: propertiesAndMasks.toggleAlphaLock,
    toggleClipping: propertiesAndMasks.toggleClipping,
    toggleCollapse: propertiesAndMasks.toggleCollapse,
    renameLayer: crud.renameLayer,
    moveLayer: crud.moveLayer,
    moveLayerToFolder: crud.moveLayerToFolder,
    reorderLayers: crud.reorderLayers,
    getEffectiveOpacity: crud.getEffectiveOpacity,
    isLayerEffectivelyVisible: crud.isLayerEffectivelyVisible,
    clearActiveLayer: documentOps.clearActiveLayer,
    setBackgroundColor: documentOps.setBackgroundColor,
    mergeDown: documentOps.mergeDown,
    mergeFolder: documentOps.mergeFolder,
    resetToNewCanvas: documentOps.resetToNewCanvas,
    setDefaultToneFrequency: (freq: number) => {
      defaultToneFrequencyRef.current = Math.max(20, Math.min(85, Math.round(freq || 60)));
    },
    clearDocument: documentOps.clearDocument,
    loadDocument: documentOps.loadDocument,
    switchDocumentSession: documentOps.switchDocumentSession,
    addLayerMask: propertiesAndMasks.addLayerMask,
    removeLayerMask: propertiesAndMasks.removeLayerMask,
    toggleLayerMask: propertiesAndMasks.toggleLayerMask,
    runWithoutLayerHistory,
    toggleMaskLinked: propertiesAndMasks.toggleMaskLinked,
    updateMaskThumbnail: propertiesAndMasks.updateMaskThumbnail,
    addAdjustmentLayer: propertiesAndMasks.addAdjustmentLayer,
    updateAdjustmentData: propertiesAndMasks.updateAdjustmentData,
    updateLayerStyles: propertiesAndMasks.updateLayerStyles,
    previewLayerStyles: propertiesAndMasks.previewLayerStyles,
    upsertTextLayer: specialLayers.upsertTextLayer,
    createFrameFolder: specialLayers.createFrameFolder,
    divideFrameFolder: specialLayers.divideFrameFolder,
    updateFrameFolders: specialLayers.updateFrameFolders,
    applyLayerTreeDelta: applyLayerTreeDeltaWithSoloSync,
    rasterizeLayer: specialLayers.rasterizeLayer,
  };
}
