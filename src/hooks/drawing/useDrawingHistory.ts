import React, { useRef, useState, useCallback, useEffect } from 'react';
import {
  CanvasDimensions,
  CanvasColorMode,
  DirtyRect,
  DocumentStateDelta,
  HistoryActionType,
  HistoryItemMeta,
  LayerItem,
  LayerTreeDelta,
  TileDelta,
  VectorStroke,
} from '../../types/editor';
import { multiplayerService } from '../../services/multiplayerService';
import {
  clearNativeLayer,
  dispatchActionToast,
  ensureNativeStrokeFlushedBeforeHistory,
  fromNativeLayerNodeMeta,
  getHistorySnapshotEntries,
  isTauriDesktopRuntime,
  nativeGetHistory,
  nativeJumpHistory,
  nativePushHistoryMeta,
  nativeRasterizeVectorLayer,
  nativeRedo,
  nativeResetHistory,
  nativeSelectiveRedo,
  nativeSelectiveUndo,
  nativeUndo,
  NativeHistoryMutationResult,
  NativeHistoryStateSnapshot,
  requestNativeThumbnails,
  subscribeNativeHistory,
  subscribeNativeStrokeCommitted,
} from '../../utils/nativeEngineBridge';
import { recoveryService } from '../../services/recoveryService';
import { flushLayerTreeDiffNow } from '../../utils/collabLayerTreeFlush';
import { documentStoreActions, useUiStore } from '../../stores';
import { applyStrokeListChange } from '../../utils/vectorEngine';
import { toNativeVectorStrokes } from './useVectorDrawing';
import {
  ApplyDocumentStateDeltaFn,
  ApplyLayerTreeDeltaFn,
  LastStrokeEndState,
  PushHistoryStepFn,
} from './types';
import { syncAllVectorMeshes } from '../../utils/vectorMeshSync';
import { t, td } from '../../i18n';

export interface UseDrawingHistoryParams {
  activeSessionId?: string | null;
  activeLayerId: string;
  activeLayerLocked: boolean;
  dimensions: CanvasDimensions;
  dimensionsRef: React.MutableRefObject<CanvasDimensions>;
  activeLayerIdRef: React.MutableRefObject<string>;
  colorModeRef: React.MutableRefObject<CanvasColorMode>;
  layersRef: React.MutableRefObject<LayerItem[] | undefined>;
  onUpdateLayerThumbnail: (layerId: string, immediate?: boolean) => void;
  onApplyLayerTreeDeltaRef?: React.MutableRefObject<ApplyLayerTreeDeltaFn | undefined>;
  onApplyDocumentStateDeltaRef?: React.MutableRefObject<ApplyDocumentStateDeltaFn | undefined>;
  onUpdateMaskThumbnailRef: React.MutableRefObject<((layerId: string) => void) | undefined>;
  isDrawingRef: React.MutableRefObject<boolean>;
  lastStrokeEndRef: React.MutableRefObject<LastStrokeEndState | null>;
  abortActiveStrokeRef: React.MutableRefObject<() => void>;
}

export interface SelectiveUndoResult {
  strokeId?: string;
  layerId: string;
  changedLayerIds?: string[];
  tileDeltas?: TileDelta[];
  syncedRemotely?: boolean;
  hadContestedTiles?: boolean;
  preservedPeerEdits?: boolean;
  conflictNotice?: string;
}

export interface HistoryPeerSyncOutcome {
  /** True when the result was mirrored to peers (connected, allowed to mutate). */
  synced: boolean;
  /** Set when the conflict-aware merge kept collaborators' pixels. */
  conflictNotice?: string;
}

/**
 * Mirrors one native undo / redo / history-jump result to collaborators.
 *
 * Streams EXACTLY `changedTiles` per layer: changed tiles go out with their pixels and tiles the
 * step emptied go out as `TILE_CODEC_EMPTY` tombstones. Streaming a layer with no coords would
 * only encode the tiles that still exist, so an undo on a previously empty area sent zero packets
 * and the stroke stayed on every other screen. Masks travel separately as mask packets.
 *
 * When the step changed the layer tree (undo of a layer delete / add, merges), the new tree is
 * flushed to peers FIRST (`LAYER_ADD` / `LAYER_TREE_SYNC`), so no tile of a restored layer can
 * reach a peer before the layer exists there. Pass `nextLayers` (the list React is about to
 * render) so the later reactive diff finds nothing left to send.
 */
export function syncNativeHistoryResultToPeers(
  res: NativeHistoryMutationResult | null | undefined,
  docId?: string | null,
  nextLayers?: LayerItem[] | null
): HistoryPeerSyncOutcome {
  if (!res) return { synced: false };
  const contested = res.contestedTileCount ?? res.selectiveOutcome?.contestedTileCount ?? 0;
  const preserved = Boolean(res.preservedPeerEdits ?? res.selectiveOutcome?.preservedPeerEdits);
  const conflictNotice = preserved
    ? t("Kept collaborators' changes on {count} overlapping tile(s)", {
        count: Math.max(1, contested),
      })
    : undefined;
  if (!multiplayerService.isConnected() || multiplayerService.getLocalRole() === 'viewer') {
    return { synced: false, conflictNotice };
  }
  const captureId = typeof res.collabCaptureId === 'number' ? res.collabCaptureId : undefined;
  if (res.layersChanged) {
    const layersForPeers =
      nextLayers && nextLayers.length > 0
        ? nextLayers
        : (res.doc?.layers ?? []).map(fromNativeLayerNodeMeta);
    // Restored layers' tiles follow below from the exact capture; the flush must not
    // full-stream them a second time.
    const tileLayers = res.changedTiles ? Object.keys(res.changedTiles) : res.changedLayerIds;
    flushLayerTreeDiffNow(layersForPeers, { skipTileStreamLayerIds: tileLayers });
  }
  if (res.changedTiles) {
    for (const [lid, coords] of Object.entries(res.changedTiles)) {
      if (!lid || !Array.isArray(coords) || coords.length === 0) continue;
      multiplayerService.streamNativeLayerTiles(lid, {
        coords,
        docId: docId ?? null,
        ...(captureId !== undefined ? { captureId } : {}),
      });
    }
  } else {
    // Older engine without exact coords: full-layer resend is the only safe fallback.
    for (const lid of res.changedLayerIds) {
      multiplayerService.streamNativeLayerTiles(lid, { docId: docId ?? null });
    }
  }
  for (const lid of res.changedMaskLayerIds ?? []) {
    if (!lid) continue;
    // A mask removed by this step must not be re-sent: encoding a mask-less layer yields a
    // full-canvas opaque mask and peers would grow a fake one. Mask removal syncs via the tree.
    const meta = res.doc?.layers?.find((l) => l.id === lid);
    // (`hasMask` is omitted from the native snapshot when false.)
    if (meta && !meta.hasMask) continue;
    multiplayerService.sendNativeLayerMask(lid, undefined, undefined, docId ?? null);
  }
  return { synced: true, conflictNotice };
}

export interface UseDrawingHistoryResult {
  activeSessionIdRef: React.MutableRefObject<string | null>;
  historyList: HistoryItemMeta[];
  historyIndex: number;
  canUndo: boolean;
  canRedo: boolean;
  pushHistoryStep: PushHistoryStepFn;
  flushPendingHistoryTasks: () => void;
  runAfterHistory: (task: () => void) => void;
  enqueueHistoryTask: (task: () => void) => void;
  jumpToHistoryIndex: (targetIndex: number) => Promise<void>;
  undo: () => void;
  redo: () => void;
  selectiveUndo: (
    peerIdToUndo?: string | number,
    strokeIdToUndo?: string
  ) => Promise<SelectiveUndoResult | null>;
  selectiveRedo: (
    peerIdToRedo?: string | number
  ) => Promise<SelectiveUndoResult | null>;
  /** False on runtimes where the native selective undo/redo command is a stub (web/wasm). */
  selectiveUndoSupported: boolean;
  clearCanvas: () => void;
  resetHistory: (targetDocumentId?: string) => void;
}

/**
 * Pure Native Rust CoW History Hook (Phase 6).
 *
 * All raster, mask, selection, filter, transform, and liquify undo/redo deltas live in
 * `crates/ink-engine`'s zero-copy CoW tile history stack. WebView2 holds zero pixel buffers
 * and zero `UndoCacheManager` entries — only lightweight `HistoryItemMeta[]` for the History panel.
 */
export function useDrawingHistory({
  activeSessionId,
  activeLayerId,
  activeLayerLocked,
  dimensionsRef,
  activeLayerIdRef,
  layersRef,
  onApplyLayerTreeDeltaRef,
  onApplyDocumentStateDeltaRef,
  isDrawingRef,
  lastStrokeEndRef,
  abortActiveStrokeRef,
}: UseDrawingHistoryParams): UseDrawingHistoryResult {
  const activeSessionIdRef = useRef<string | null>(activeSessionId ?? null);
  const initializedHistoryDocRef = useRef<string | null>(null);
  const historyIndexRef = useRef<number>(-1);
  const historyEntriesRef = useRef<HistoryItemMeta[]>([]);
  const lastHistorySigRef = useRef<string>('');
  const pendingHistoryTasksRef = useRef<Array<() => void>>([]);

  // Serialized FIFO history mutation queue + monotonic revision & document generation guards (#6.3/#6.25)
  const historyOpInFlightRef = useRef<boolean>(false);
  const historyOpQueueRef = useRef<Array<{ run: () => Promise<void>; cancel: () => void }>>([]);
  const mutationSeqRef = useRef<number>(0);
  const lastAppliedSeqRef = useRef<number>(0);
  const docGenerationRef = useRef<number>(0);

  const [historyList, setHistoryList] = useState<HistoryItemMeta[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>(-1);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const resolveSnapshotIndex = useCallback(
    (snap: NativeHistoryStateSnapshot, entries: HistoryItemMeta[]): number => {
      if (typeof snap.index === 'number' && Number.isFinite(snap.index)) {
        return snap.index;
      }
      const legacyIndex = (snap as NativeHistoryStateSnapshot & { currentIndex?: number }).currentIndex;
      if (typeof legacyIndex === 'number' && Number.isFinite(legacyIndex)) {
        return legacyIndex;
      }
      return entries.length - 1;
    },
    []
  );

  const applyNativeHistorySnapshot = useCallback(
    (snap: NativeHistoryStateSnapshot | null | undefined) => {
      if (!snap || typeof snap !== 'object') return;
      const entries = getHistorySnapshotEntries(snap);
      const safeIndex = resolveSnapshotIndex(snap, entries);
      const lastEntryId = entries.length > 0 ? entries[entries.length - 1]?.id ?? '' : '';
      const currentEntryId =
        safeIndex >= 0 && safeIndex < entries.length ? entries[safeIndex]?.id ?? '' : '';
      const nextCanUndo = Boolean(snap.canUndo);
      const nextCanRedo = Boolean(snap.canRedo);
      const sig = `${safeIndex}|${entries.length}|${lastEntryId}|${currentEntryId}|${nextCanUndo ? 1 : 0}|${nextCanRedo ? 1 : 0}`;
      if (sig === lastHistorySigRef.current) return;
      lastHistorySigRef.current = sig;

      historyIndexRef.current = safeIndex;
      historyEntriesRef.current = entries;
      setHistoryIndex(safeIndex);
      setCanUndo(nextCanUndo);
      setCanRedo(nextCanRedo);
      setHistoryList(entries);
    },
    [resolveSnapshotIndex]
  );

  /** Texts and stroke lists when the running undo or redo was sent: another one means an edit. */
  const textsBeforeStepRef = useRef(new Map<string, LayerItem['textData']>());
  const strokeListsBeforeStepRef = useRef(new Map<string, VectorStroke[] | undefined>());

  const applyNativeMutationResult = useCallback(
    (
      res: NativeHistoryMutationResult | null,
      direction: 'undo' | 'redo' = 'redo',
      guard?: { opSeq: number; docGen: number }
    ): boolean => {
      if (!res || !res.doc) return false;
      if (guard) {
        if (guard.docGen !== docGenerationRef.current) return false;
        if (guard.opSeq < lastAppliedSeqRef.current) return false;
        lastAppliedSeqRef.current = guard.opSeq;
      }
      if (activeSessionIdRef.current && res.doc.id && res.doc.id !== activeSessionIdRef.current) {
        return false;
      }
      applyNativeHistorySnapshot(res.doc.history);
      if (res.documentStateDelta) {
        onApplyDocumentStateDeltaRef?.current?.(res.documentStateDelta, direction);
      }
      const docStateDelta = res.documentStateDelta as DocumentStateDelta | undefined;
      if (
        'canvasTexture' in res.doc ||
        docStateDelta?.beforeCanvasTexture !== undefined ||
        docStateDelta?.afterCanvasTexture !== undefined
      ) {
        documentStoreActions.setCanvasTexture(res.doc.canvasTexture ?? null, res.doc.id);
      }
      if (res.dimensionsChanged) {
        dimensionsRef.current = res.doc.dimensions;
        documentStoreActions.setDimensions(res.doc.dimensions, res.doc.id);
      }
      const redraw = new Set<LayerItem>();
      if (res.layersChanged) {
        const prevLayers = layersRef.current ?? [];
        const hydrated = res.doc.layers.map(fromNativeLayerNodeMeta).map((layer) => {
          const live = prevLayers.find((l) => l.id === layer.id);
          if (!live || !textsBeforeStepRef.current.has(layer.id)) return layer;
          // The engine gets edits made during the step after it
          if (live.textData !== textsBeforeStepRef.current.get(layer.id)) {
            return { ...layer, name: live.name, type: live.type, textData: live.textData };
          }
          if (live.vectorStrokes === strokeListsBeforeStepRef.current.get(layer.id)) return layer;
          const edited = { ...layer, vectorStrokes: live.vectorStrokes };
          for (const { layerId, change } of res.strokeChanges ?? []) {
            if (layerId !== layer.id) continue;
            edited.vectorStrokes = applyStrokeListChange(edited.vectorStrokes ?? [], change);
            redraw.add(edited);
          }
          return edited;
        });
        const prevActive = activeLayerIdRef.current;
        const nextActive = res.doc.activeLayerId ?? hydrated[0]?.id ?? '';
        layersRef.current = hydrated;
        if (nextActive) {
          activeLayerIdRef.current = nextActive;
        }
        onApplyLayerTreeDeltaRef?.current?.(
          {
            beforeLayers: prevLayers,
            afterLayers: hydrated,
            beforeActiveLayerId: prevActive,
            afterActiveLayerId: nextActive,
          },
          'redo'
        );
      }
      // The rest of the layer tree stays as it is: replacing it would end solo mode
      if (!res.layersChanged) {
        for (const { layerId, change } of res.strokeChanges ?? []) {
          const layer = layersRef.current?.find((l) => l.id === layerId);
          if (!layer) continue;
          const edited = layer.vectorStrokes !== strokeListsBeforeStepRef.current.get(layerId);
          layer.vectorStrokes = applyStrokeListChange(layer.vectorStrokes ?? [], change);
          strokeListsBeforeStepRef.current.set(layerId, edited ? undefined : layer.vectorStrokes);
          if (edited) redraw.add(layer);
        }
      }
      // An edit made during the step was drawn with the strokes from before it
      for (const layer of redraw) {
        const paths = toNativeVectorStrokes(layer.vectorStrokes ?? []);
        void nativeRasterizeVectorLayer(layer.id, paths, false, res.doc.id).catch(() => {});
      }
      if (res.changedLayerIds.length > 0) {
        void requestNativeThumbnails(res.doc.id, res.changedLayerIds);
      }
      if (
        res.changedLayerIds.length > 0 ||
        res.dimensionsChanged ||
        res.layersChanged ||
        res.documentStateDelta
      ) {
        documentStoreActions.markDocumentDirty(res.doc.id, true);
      }
      // A canvas resize was undone or redone
      if (res.dimensionsChanged) {
        recoveryService.notifyCanvasResized(res.doc.id, Promise.resolve());
      }
      return true;
    },
    [
      activeLayerIdRef,
      applyNativeHistorySnapshot,
      dimensionsRef,
      layersRef,
      onApplyDocumentStateDeltaRef,
      onApplyLayerTreeDeltaRef,
    ]
  );

  const clearHistoryOpQueue = useCallback(() => {
    const queued = historyOpQueueRef.current.splice(0);
    for (const job of queued) {
      try {
        job.cancel();
      } catch {
        // Ignore cancellation errors
      }
    }
  }, []);

  const drainHistoryOpQueue = useCallback(() => {
    if (historyOpInFlightRef.current) return;
    const nextJob = historyOpQueueRef.current.shift();
    if (!nextJob) return;
    historyOpInFlightRef.current = true;
    let p: Promise<void>;
    try {
      p = nextJob.run();
    } catch {
      try {
        nextJob.cancel();
      } catch {
        // Ignore
      }
      historyOpInFlightRef.current = false;
      drainHistoryOpQueue();
      return;
    }
    void p.finally(() => {
      historyOpInFlightRef.current = false;
      drainHistoryOpQueue();
    });
  }, []);

  // Subscribe to live Rust CoW history updates & committed native strokes so history,
  // undo/redo buttons, and the dirty-document (`*`) indicator always stay synchronized.
  useEffect(() => {
    const unsubHistory = subscribeNativeHistory((ev) => {
      if (activeSessionIdRef.current && ev.docId !== activeSessionIdRef.current) return;
      applyNativeHistorySnapshot(ev.history);
    });
    const unsubStroke = subscribeNativeStrokeCommitted((ev) => {
      const targetDocId = ev.docId || activeSessionIdRef.current;
      if (activeSessionIdRef.current && ev.docId && ev.docId !== activeSessionIdRef.current) return;
      if (ev.history) {
        applyNativeHistorySnapshot(ev.history);
      }
      if (targetDocId) {
        documentStoreActions.markDocumentDirty(targetDocId, true);
        recoveryService.notifyNativeStrokeCommitted(targetDocId);
      }
    });
    return () => {
      unsubHistory();
      unsubStroke();
    };
  }, [applyNativeHistorySnapshot]);

  const pushHistoryStep = useCallback<PushHistoryStepFn>(
    (
      actionType: HistoryActionType,
      label: string,
      _beforeData: ImageData | null,
      _afterData: ImageData | null,
      targetLayerId: string,
      _dirtyRect?: DirtyRect,
      explicitTileDeltas?: TileDelta[],
      _vectorDelta?: { before: VectorStroke[]; after: VectorStroke[] },
      _peerId?: string | number,
      _strokeId?: string,
      _isMaskEdit?: boolean,
      _layerTreeDelta?: LayerTreeDelta,
      documentStateDelta?: DocumentStateDelta
    ) => {
      const docId = activeSessionIdRef.current;
      if (!docId) return;
      // Rust owns all raster/layer CoW history; forward compact metadata deltas (rulers, timeline, selection)
      if (documentStateDelta && !explicitTileDeltas?.length) {
        void nativePushHistoryMeta({
          docId,
          actionType,
          label,
          layerId: targetLayerId || null,
          documentStateDelta,
          coalesceKey: documentStateDelta.coalesceKey,
        })
          .then((snap) => {
            if (snap && activeSessionIdRef.current === docId) {
              applyNativeHistorySnapshot(snap);
            }
          })
          .catch((err) => console.warn('[History] Native pushHistoryMeta failed:', err));
      }
    },
    [applyNativeHistorySnapshot]
  );

  const flushPendingHistoryTasks = useCallback(() => {
    const tasks = pendingHistoryTasksRef.current.splice(0);
    for (const task of tasks) {
      try {
        task();
      } catch (err) {
        console.warn('[History] Error flushing pending task:', err);
      }
    }
  }, []);

  const enqueueHistoryTask = useCallback((task: () => void) => {
    pendingHistoryTasksRef.current.push(task);
    queueMicrotask(() => {
      const next = pendingHistoryTasksRef.current.shift();
      if (next) {
        try {
          next();
        } catch (err) {
          console.warn('[History] Error running queued task:', err);
        }
      }
    });
  }, []);

  const enqueueSerializedHistoryOp = useCallback(
    <T,>(
      executor: (ctx: { docId: string; opSeq: number; docGen: number }) => Promise<T | null>
    ): Promise<T | null> => {
      const docId = activeSessionIdRef.current;
      if (!docId) return Promise.resolve(null);
      const docGen = docGenerationRef.current;
      const opSeq = ++mutationSeqRef.current;

      return new Promise<T | null>((resolve) => {
        let settled = false;
        const finish = (value: T | null) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };

        const runJob = async () => {
          if (docGen !== docGenerationRef.current || activeSessionIdRef.current !== docId) {
            finish(null);
            return;
          }
          flushPendingHistoryTasks();
          if (isDrawingRef.current) {
            abortActiveStrokeRef.current();
          }
          const needsNativeBarrier =
            isTauriDesktopRuntime() ||
            recoveryService.getIsDrawingActive() ||
            useUiStore.getState().isDrawing;
          if (needsNativeBarrier) {
            await ensureNativeStrokeFlushedBeforeHistory();
            if (docGen !== docGenerationRef.current || activeSessionIdRef.current !== docId) {
              finish(null);
              return;
            }
          }
          try {
            strokeListsBeforeStepRef.current = new Map(
              (layersRef.current ?? []).map((l) => [l.id, l.vectorStrokes])
            );
            textsBeforeStepRef.current = new Map(
              (layersRef.current ?? []).map((l) => [l.id, l.textData])
            );
            const result = await executor({ docId, opSeq, docGen });
            finish(result);
          } catch (err) {
            console.warn('[History] Serialized native history op failed:', err);
            finish(null);
          }
        };

        historyOpQueueRef.current.push({
          run: runJob,
          cancel: () => finish(null),
        });
        drainHistoryOpQueue();
      });
    },
    [abortActiveStrokeRef, drainHistoryOpQueue, flushPendingHistoryTasks, isDrawingRef, layersRef]
  );

  /**
   * Runs `task` at once, or in its turn behind undo and redo steps that are still on their way.
   * Dropped with them when the document changes.
   */
  const runAfterHistory = useCallback(
    (task: () => void) => {
      const run = () => {
        flushPendingHistoryTasks();
        task();
      };
      if (!historyOpInFlightRef.current && historyOpQueueRef.current.length === 0) {
        run();
        return;
      }
      historyOpQueueRef.current.push({ run: async () => run(), cancel: () => {} });
    },
    [flushPendingHistoryTasks]
  );

  const emitHistoryActionToast = useCallback(
    (
      direction: 'undo' | 'redo',
      prevIndex: number,
      candidateLabel: string,
      res: NativeHistoryMutationResult
    ) => {
      const nextEntries = getHistorySnapshotEntries(res.doc.history);
      const nextIndex = resolveSnapshotIndex(res.doc.history, nextEntries);
      const didMutate =
        nextIndex !== prevIndex ||
        res.changedLayerIds.length > 0 ||
        res.layersChanged ||
        res.dimensionsChanged ||
        Boolean(res.documentStateDelta);
      if (!didMutate) return;
      // Undo of a floating selection first records its move, then reverts exactly that step.
      const undidPendingMove = direction === 'undo' && nextIndex === prevIndex;
      const resolvedLabel =
        (undidPendingMove && nextEntries[nextIndex + 1]?.label) ||
        candidateLabel ||
        (direction === 'undo'
          ? nextEntries[nextIndex + 1]?.label
          : nextIndex >= 0
            ? nextEntries[nextIndex]?.label
            : '') ||
        '';
      const prefix = direction === 'undo' ? t('Undo') : t('Redo');
      dispatchActionToast(resolvedLabel ? `${prefix}: ${td(resolvedLabel)}` : prefix, 'history');
    },
    [resolveSnapshotIndex]
  );

  const jumpToHistoryIndex = useCallback(
    async (targetIndex: number) => {
      if (multiplayerService.isConnected() && multiplayerService.getLocalRole() === 'viewer') return;
      await enqueueSerializedHistoryOp(async ({ docId, opSeq, docGen }) => {
        const prevIndex = historyIndexRef.current;
        const prevEntries = historyEntriesRef.current;
        const direction: 'undo' | 'redo' = targetIndex < prevIndex ? 'undo' : 'redo';
        const candidateLabel =
          (targetIndex >= 0 && targetIndex < prevEntries.length
            ? prevEntries[targetIndex]?.label
            : '') || '';
        const res = await nativeJumpHistory(docId, targetIndex);
        if (res && applyNativeMutationResult(res, direction, { opSeq, docGen })) {
          emitHistoryActionToast(direction, prevIndex, candidateLabel, res);
          const sync = syncNativeHistoryResultToPeers(res, docId, layersRef.current);
          if (sync.conflictNotice) dispatchActionToast(sync.conflictNotice, 'history');
        }
        return res;
      });
    },
    [applyNativeMutationResult, emitHistoryActionToast, enqueueSerializedHistoryOp]
  );

  const undo = useCallback(() => {
    if (multiplayerService.isConnected() && multiplayerService.getLocalRole() === 'viewer') return;
    void enqueueSerializedHistoryOp(async ({ docId, opSeq, docGen }) => {
      const prevIndex = historyIndexRef.current;
      const prevEntries = historyEntriesRef.current;
      const candidateLabel =
        prevIndex >= 0 && prevIndex < prevEntries.length ? prevEntries[prevIndex]?.label ?? '' : '';
      const res = await nativeUndo(docId);
      if (res && applyNativeMutationResult(res, 'undo', { opSeq, docGen })) {
        emitHistoryActionToast('undo', prevIndex, candidateLabel, res);
        syncNativeHistoryResultToPeers(res, docId, layersRef.current);
        // Phase 2: Sync GPU vector meshes after undo (vector strokes may have changed).
        void syncAllVectorMeshes(docId, layersRef.current ?? []).catch(() => {});
      }
      return res;
    });
  }, [applyNativeMutationResult, emitHistoryActionToast, enqueueSerializedHistoryOp]);

  const redo = useCallback(() => {
    if (multiplayerService.isConnected() && multiplayerService.getLocalRole() === 'viewer') return;
    void enqueueSerializedHistoryOp(async ({ docId, opSeq, docGen }) => {
      const prevIndex = historyIndexRef.current;
      const prevEntries = historyEntriesRef.current;
      const candidateLabel =
        prevIndex + 1 >= 0 && prevIndex + 1 < prevEntries.length
          ? prevEntries[prevIndex + 1]?.label ?? ''
          : '';
      const res = await nativeRedo(docId);
      if (res && applyNativeMutationResult(res, 'redo', { opSeq, docGen })) {
        emitHistoryActionToast('redo', prevIndex, candidateLabel, res);
        syncNativeHistoryResultToPeers(res, docId, layersRef.current);
        // Phase 2: Sync GPU vector meshes after redo (vector strokes may have changed).
        void syncAllVectorMeshes(docId, layersRef.current ?? []).catch(() => {});
      }
      return res;
    });
  }, [applyNativeMutationResult, emitHistoryActionToast, enqueueSerializedHistoryOp]);

  const selectiveUndo = useCallback(
    async (
      peerIdToUndo?: string | number,
      strokeIdToUndo?: string
    ): Promise<SelectiveUndoResult | null> => {
      return enqueueSerializedHistoryOp(async ({ docId, opSeq, docGen }) => {
        const prevIndex = historyIndexRef.current;
        const res = await nativeSelectiveUndo(
          docId,
          peerIdToUndo !== undefined ? String(peerIdToUndo) : undefined,
          strokeIdToUndo
        );
        if (!res) return null;
        if (!applyNativeMutationResult(res, 'undo', { opSeq, docGen })) return null;
        emitHistoryActionToast('undo', prevIndex, '', res);
        const isLocal = !peerIdToUndo || peerIdToUndo === 'local';
        // Only the peer who undid its own stroke broadcasts the result; a remote-requested
        // undo arrives here already mirrored by that peer's tiles.
        const sync: HistoryPeerSyncOutcome = isLocal
          ? syncNativeHistoryResultToPeers(res, docId, layersRef.current)
          : { synced: false };
        const preserved = Boolean(res.preservedPeerEdits ?? res.selectiveOutcome?.preservedPeerEdits);
        return {
          strokeId: res.selectiveOutcome?.strokeId ?? strokeIdToUndo,
          layerId: res.selectiveOutcome?.layerId ?? res.changedLayerIds[0] ?? activeLayerId,
          changedLayerIds: res.changedLayerIds,
          syncedRemotely: true,
          hadContestedTiles: (res.contestedTileCount ?? 0) > 0,
          preservedPeerEdits: preserved,
          ...(sync.conflictNotice ? { conflictNotice: sync.conflictNotice } : {}),
        };
      });
    },
    [activeLayerId, applyNativeMutationResult, emitHistoryActionToast, enqueueSerializedHistoryOp]
  );

  const selectiveRedo = useCallback(
    async (peerIdToRedo?: string | number): Promise<SelectiveUndoResult | null> => {
      return enqueueSerializedHistoryOp(async ({ docId, opSeq, docGen }) => {
        const prevIndex = historyIndexRef.current;
        const res = await nativeSelectiveRedo(
          docId,
          peerIdToRedo !== undefined ? String(peerIdToRedo) : undefined
        );
        if (!res) return null;
        if (!applyNativeMutationResult(res, 'redo', { opSeq, docGen })) return null;
        emitHistoryActionToast('redo', prevIndex, '', res);
        const isLocal = !peerIdToRedo || peerIdToRedo === 'local';
        const sync: HistoryPeerSyncOutcome = isLocal
          ? syncNativeHistoryResultToPeers(res, docId, layersRef.current)
          : { synced: false };
        const preserved = Boolean(res.preservedPeerEdits ?? res.selectiveOutcome?.preservedPeerEdits);
        return {
          strokeId: res.selectiveOutcome?.strokeId ?? undefined,
          layerId: res.selectiveOutcome?.layerId ?? res.changedLayerIds[0] ?? activeLayerId,
          changedLayerIds: res.changedLayerIds,
          syncedRemotely: true,
          hadContestedTiles: (res.contestedTileCount ?? 0) > 0,
          preservedPeerEdits: preserved,
          ...(sync.conflictNotice ? { conflictNotice: sync.conflictNotice } : {}),
        };
      });
    },
    [activeLayerId, applyNativeMutationResult, emitHistoryActionToast, enqueueSerializedHistoryOp]
  );

  const clearCanvas = useCallback(() => {
    if (!activeLayerId || activeLayerLocked) return;
    const dims = dimensionsRef.current;
    if (dims.width <= 0 || dims.height <= 0) return;
    const docId = activeSessionIdRef.current;
    if (!docId) return;
    // Rust empties the stroke list too: a kept one would bring the strokes back
    const cleared = layersRef.current?.find((l) => l.id === activeLayerId);
    const strokes = cleared?.vectorStrokes;
    if (cleared && strokes) cleared.vectorStrokes = [];
    void clearNativeLayer(docId, activeLayerId, true)
      .then((snap) => {
        if (snap && activeSessionIdRef.current === docId) {
          applyNativeHistorySnapshot(snap.history);
          documentStoreActions.markDocumentDirty(docId, true);
          void requestNativeThumbnails(docId, [activeLayerId]);
          // The menu's "Clear canvas" lands here directly (not through the collab wrapper), so
          // peers must hear about it or the layer stays painted on every other screen.
          // sendLayerClear itself refuses for viewers / disconnected sessions.
          if (multiplayerService.isConnected() && multiplayerService.getLocalRole() !== 'viewer') {
            multiplayerService.sendLayerClear(activeLayerId);
            if (activeLayerId.startsWith('layer-bg')) {
              // Same as the collab wrapper: a cleared background is re-filled, so send its tiles.
              multiplayerService.streamNativeLayerTiles(activeLayerId, { docId });
            }
          }
        }
      })
      .catch((err) => {
        // The layer can have been replaced by a copy since
        const kept = layersRef.current?.find((l) => l.id === activeLayerId);
        if (kept && strokes) kept.vectorStrokes = [...strokes, ...(kept.vectorStrokes ?? [])];
        console.warn('[History] Native clearCanvas failed:', err);
      });
  }, [activeLayerId, activeLayerLocked, applyNativeHistorySnapshot, dimensionsRef, layersRef]);

  const resetHistory = useCallback(
    (targetDocumentId?: string) => {
      flushPendingHistoryTasks();
      const docId = targetDocumentId ?? activeSessionIdRef.current;
      if (!targetDocumentId || targetDocumentId === activeSessionIdRef.current) {
        docGenerationRef.current += 1;
        clearHistoryOpQueue();
        lastAppliedSeqRef.current = 0;
      }
      if (!docId) {
        lastHistorySigRef.current = '';
        historyIndexRef.current = -1;
        historyEntriesRef.current = [];
        setHistoryList([]);
        setHistoryIndex(-1);
        setCanUndo(false);
        setCanRedo(false);
        return;
      }
      lastHistorySigRef.current = '';
      void nativeResetHistory(docId, t('New Document'))
        .then((snap) => {
          if (snap && (!targetDocumentId || targetDocumentId === activeSessionIdRef.current)) {
            applyNativeHistorySnapshot(snap);
          }
        })
        .catch((err) => console.warn('[History] Native resetHistory failed:', err));
    },
    [applyNativeHistorySnapshot, clearHistoryOpQueue, flushPendingHistoryTasks]
  );

  // Cancel any queued history promises on unmount so awaited callers never hang
  useEffect(() => {
    return () => {
      docGenerationRef.current += 1;
      clearHistoryOpQueue();
    };
  }, [clearHistoryOpQueue]);

  // Sync history list from Rust whenever the active document tab changes (including initial mount)
  useEffect(() => {
    const nextDocId = activeSessionId ?? null;
    const prevDocId = activeSessionIdRef.current;
    const alreadyInitialized = initializedHistoryDocRef.current === nextDocId;
    if (prevDocId === nextDocId && alreadyInitialized) return;

    if (prevDocId !== nextDocId) {
      docGenerationRef.current += 1;
      clearHistoryOpQueue();
      lastAppliedSeqRef.current = 0;
      flushPendingHistoryTasks();
      if (isDrawingRef.current) {
        abortActiveStrokeRef.current();
      }
      lastStrokeEndRef.current = null;
    }

    activeSessionIdRef.current = nextDocId;
    initializedHistoryDocRef.current = nextDocId;
    lastHistorySigRef.current = '';

    if (!nextDocId) {
      historyIndexRef.current = -1;
      historyEntriesRef.current = [];
      setHistoryList([]);
      setHistoryIndex(-1);
      setCanUndo(false);
      setCanRedo(false);
      return;
    }

    const fetchDocGen = docGenerationRef.current;
    void nativeGetHistory(nextDocId)
      .then((snap) => {
        if (
          snap &&
          fetchDocGen === docGenerationRef.current &&
          activeSessionIdRef.current === nextDocId
        ) {
          applyNativeHistorySnapshot(snap);
        }
      })
      .catch(() => {});
  }, [
    abortActiveStrokeRef,
    activeSessionId,
    applyNativeHistorySnapshot,
    clearHistoryOpQueue,
    flushPendingHistoryTasks,
    isDrawingRef,
    lastStrokeEndRef,
  ]);

  // Capability, not a null probe: wasm stubs selective undo/redo to null, and null is also
  // the docGen guard-failure result above -- callers must branch on this before calling.
  const selectiveUndoSupported = isTauriDesktopRuntime();

  return {
    activeSessionIdRef,
    historyList,
    historyIndex,
    canUndo,
    canRedo,
    pushHistoryStep,
    flushPendingHistoryTasks,
    runAfterHistory,
    enqueueHistoryTask,
    jumpToHistoryIndex,
    undo,
    redo,
    selectiveUndo,
    selectiveRedo,
    selectiveUndoSupported,
    clearCanvas,
    resetHistory,
  };
}
