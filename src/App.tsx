import { whenStageReady } from './utils/stage3D';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AnimationTimeline,
  BlendMode,
  DocumentStateDelta,
  ExpressionColor,
  FilterType,
  LayerColorLabel,
  LayerItem,
  LayerTreeDelta,
  isFolderLikeLayer,
} from './types/editor';
import {
  AnimationCelInsertMode,
  MAX_ANIMATION_FRAMES,
  isActiveLayerHiddenOnEmptyFrame,
  applyCelInsertAction,
  createDefaultAnimationTimeline,
  createDisabledAnimationTimelineMarker,
  getParkedAnimationTimeline,
  parkAnimationTimeline,
  restoreParkedAnimationTimeline,
  getCelSpanAtFrame,
  insertCelAtPlayhead,
  removeCelSpanAtFrame,
  setFrameCel,
} from './utils/animationEngine';
import { addCelLayer, createCelFolder, planCelFolder } from './utils/celFolder';
import { addCelTrack, getAllCelIds, getCelTracksSignature } from './utils/animationTracks';
import {
  addSymbolDrawing,
  createSymbol,
  duplicateSymbolDrawing,
  getNewDrawingName,
  isInSymbol,
  type SymbolAction,
  type SymbolChange,
} from './utils/layerSymbols';
import { screenToCanvas } from './utils/canvasUtils';
import { installConsoleCapture, installWebGPUCapture } from './utils/debugLog';
import { createDefaultPageFrame } from './utils/frameEngine';
import { AutoAction, AutoActionExecutionContext, executeAutoAction } from './utils/autoActionEngine';
import { globalTimelapseManager, TimelapseLiveCaptureContext } from './utils/timelapseEngine';
import {
  addNativeLayer,
  clearNativeLayer,
  deleteNativeLayer,
  duplicateNativeLayer,
  flattenNativeDocument,
  fromNativeLayerNodeMeta,
  initNativeEngineBridge,
  isNativeCanvasActive,
  mergeNativeLayers,
  mergeNativeVisibleToNewLayer,
  nativeSelectionFillColor,
  requestNativeThumbnails,
  subscribeNativeAutoCreatedCel,
  syncNativeDocumentMeta,
  syncNativeLayers,
  updateNativeLayer,
} from './utils/nativeEngineBridge';
import { runConnectedHistoryStep } from './utils/collabHistoryMode';
import { multiplayerService } from './services/multiplayerService';
import { recoveryService } from './services/recoveryService';
import { updaterService } from './services/updaterService';
import { useCanvasDrawing } from './hooks/useCanvasDrawing';
import {
  PushHistoryStepFn,
  useFrameEditTool,
  useGradientTool,
  usePenTool,
  useRetouchTool,
  useSelectionTools,
  useShapeAndFillTools,
} from './hooks/drawing';
import { useCanvasNavigation } from './hooks/useCanvasNavigation';
import type { NotebookWorldClamp } from './utils/notebookWorldCamera';
import {
  createLayerTreeSnapshotDelta,
  getEffectiveLockReason,
  isBackgroundLayerId,
  useLayerManager,
} from './hooks/useLayerManager';
import { useTextLayerFonts } from './hooks/usePrivateFonts';
import { useToneTextureAutoRegistration } from './services/toneTextureLibrary';
import {
  computeMoveLayerStep,
  getAdjacentVisibleLayerId,
  getFolderDescendantIds,
} from './hooks/layerManager/layerTreeOps';
import { useCollabSync } from './hooks/useCollabSync';
import { useTonalAndFilterActions } from './hooks/useTonalAndFilterActions';
import { FILTER_LABELS } from './utils/filterDefinitions';
import { useAppMenuSections } from './hooks/useAppMenuSections';
import { useExternalFileDrop } from './hooks/useExternalFileDrop';
import {
  autoActionStoreActions,
  documentStoreActions,
  hydrateStartupActiveBrush,
  scene3DBridge,
  selectHasOpenDocument,
  uiStoreActions,
  use3DStore,
  useDocumentStore,
  useToolStore,
  useUiStore,
} from './stores';
import {
  DocumentLifecycleManager,
  useDocumentLifecycle,
} from './components/DocumentLifecycleManager';
import { GlobalShortcutListener } from './components/GlobalShortcutListener';
import { projectManager } from './services/projectManager';
import { ModalHost } from './components/ModalHost';
import { AppShell } from './components/AppShell';
import { notifySplashAppReady, reportSplashProgress } from './utils/splashBridge';
import { t, tc, td } from './i18n';
import { localizeCollabMessage } from './utils/collabPermissions';

function cloneAnimationTimelineForHistory(
  timeline: AnimationTimeline | null | undefined
): AnimationTimeline | null {
  if (!timeline) return null;
  return {
    ...timeline,
    cels: { ...timeline.cels },
    onionSkin: { ...timeline.onionSkin },
    isPlaying: false,
  };
}

function analyzeAnimationTimelineDiff(
  before: AnimationTimeline | null,
  after: AnimationTimeline | null
): { changed: boolean; label: string; coalesceKey?: string } {
  if (!before && !after) return { changed: false, label: '' };
  if (!before && after) return { changed: true, label: t('Enable Animation Timeline') };
  if (before && !after) return { changed: true, label: t('Disable Animation Timeline') };
  if (!before || !after) return { changed: false, label: '' };

  // Playback only moves the playhead: the same objects need no deep comparison
  if (
    (before.cels !== after.cels || before.otherTracks !== after.otherTracks) &&
    getCelTracksSignature(before) !== getCelTracksSignature(after)
  ) {
    return { changed: true, label: t('Update Animation Cels') };
  }
  if (before.audioClips !== after.audioClips) {
    return { changed: true, label: t('Update Animation Sound') };
  }
  if (before.camera !== after.camera) {
    return { changed: true, label: t('Update Animation Camera') };
  }
  if (before.motions !== after.motions) {
    return { changed: true, label: t('Update Layer Motion') };
  }
  if (before.symbols !== after.symbols) {
    return { changed: true, label: t('Update Symbol') };
  }
  if (
    before.fps !== after.fps ||
    before.totalFrames !== after.totalFrames ||
    Boolean(before.loop) !== Boolean(after.loop) ||
    (before.onionSkin !== after.onionSkin &&
      JSON.stringify(before.onionSkin) !== JSON.stringify(after.onionSkin))
  ) {
    return {
      changed: true,
      label: t('Update Animation Timeline'),
      coalesceKey: 'animation-timeline-settings',
    };
  }
  return { changed: false, label: '' };
}

export function App() {
  const dimensions = useDocumentStore((s) => s.dimensions);
  const colorMode = useDocumentStore((s) => s.colorMode);
  const documents = useDocumentStore((s) => s.documents);
  const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
  const hasOpenDocument = useDocumentStore(selectHasOpenDocument);
  const softProofSettings = useDocumentStore((s) => s.softProofSettings);
  const perspectiveRuler = useDocumentStore((s) => s.perspectiveRuler);
  const straightRuler = useDocumentStore((s) => s.straightRuler);
  const activeEditTarget = useDocumentStore((s) => s.activeEditTarget);
  const animationTimeline = useDocumentStore((s) => s.animationTimeline);
  const is3DLayerOpen = useUiStore((s) => s.is3DLayerOpen);
  const canUndo3D = use3DStore((s) => s.canUndo3D);
  const canRedo3D = use3DStore((s) => s.canRedo3D);
  const appView = useUiStore((s) => s.appView);

  // Probe native DX12 engine readiness immediately on App mount so startup documents
  // and cold-launch files never race ahead of `initNativeEngineBridge()`.
  // Also hydrate any imported custom brush restored synchronously from the lightweight
  // localStorage index so its IndexedDB tips/textures are loaded for drawing and previews.
  useEffect(() => {
    void initNativeEngineBridge();
    void hydrateStartupActiveBrush();
  }, []);

  // Delayed silent startup check for desktop Tauri updates (never blocks startup or crash recovery)
  useEffect(() => {
    return updaterService.scheduleStartupUpdateCheck(4500);
  }, []);

  // Temporary debug log capture for GPU vector pass investigation
  useEffect(() => {
    installConsoleCapture();
    installWebGPUCapture();
  }, []);

  // Signal native Tauri splash screen handoff once App mounts and completes its first paint
  useEffect(() => {
    if (typeof window === 'undefined') return;
    void reportSplashProgress(85, 'Restoring workspace...');

    let cancelled = false;
    let readySent = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const signalReady = () => {
      if (cancelled || readySent) return;
      readySent = true;
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      void notifySplashAppReady();
    };

    const rafId = window.requestAnimationFrame(signalReady);
    // Short fallback in case WebView2 throttles rAF while the hidden main window is not yet visible
    fallbackTimer = setTimeout(signalReady, 32);

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };
  }, []);

  const selectiveUndoRef = useRef<(peerId?: string | number, strokeId?: string) => unknown>(() => {});
  const pushHistoryStepRef = useRef<PushHistoryStepFn | null>(null);
  const resetHistoryRef = useRef<((targetDocumentId?: string) => void) | null>(null);
  const flushPendingHistoryTasksRef = useRef<() => void>(() => {});
  const showToast = uiStoreActions.showToast;

  // Layer Management System
  const layerMgr = useLayerManager({
    dimensions,
    activeSessionId: activeDocumentId,
    pushHistoryStepRef,
  });
  useToneTextureAutoRegistration(layerMgr.layers);
  useTextLayerFonts(layerMgr.layers);

  const activeDoc = documents.find((d) => d.id === activeDocumentId);
  const activeAnimationTimeline =
    activeDoc?.animation !== undefined ? activeDoc.animation : animationTimeline;

  const lastSyncedNativeAnimSigRef = useRef<{
    docId: string;
    sig: string;
    timeline: AnimationTimeline | null;
  }>({
    docId: '',
    sig: '',
    timeline: null,
  });

  const applyAnimationTimelineState = useCallback(
    (timeline: AnimationTimeline | null, markDirty = true) => {
      documentStoreActions.setAnimationTimeline(timeline);
      const docId = useDocumentStore.getState().activeDocumentId;
      if (docId) {
        if (markDirty) {
          documentStoreActions.setDocuments((docs) =>
            docs.map((d) =>
              d.id === docId ? { ...d, animation: timeline } : d
            )
          );
          documentStoreActions.markDocumentDirty(docId, true);
        }
        // Mirror structural timeline changes into the native Rust Document so saves,
        // checkpoints, and snapshots always hold the up-to-date frame->cel mapping
        // without spamming IPC on playback frame ticks.
        // Turning the timeline off sends an explicit "disabled" marker: a plain `null` is
        // ignored natively, so the old timeline would otherwise be saved and come back on reopen.
        const synced = lastSyncedNativeAnimSigRef.current;
        const onlyPlayheadMoved =
          synced.docId === docId &&
          timeline !== null &&
          synced.timeline !== null &&
          synced.timeline.cels === timeline.cels &&
          synced.timeline.otherTracks === timeline.otherTracks &&
          synced.timeline.audioClips === timeline.audioClips &&
          synced.timeline.camera === timeline.camera &&
          synced.timeline.motions === timeline.motions &&
          synced.timeline.symbols === timeline.symbols &&
          synced.timeline.onionSkin === timeline.onionSkin &&
          synced.timeline.fps === timeline.fps &&
          synced.timeline.totalFrames === timeline.totalFrames &&
          synced.timeline.loop === timeline.loop;
        if (isNativeCanvasActive() && !onlyPlayheadMoved) {
          const persistable = timeline
            ? { ...timeline, isPlaying: false }
            : createDisabledAnimationTimelineMarker(getParkedAnimationTimeline(docId));
          const sig = timeline
            ? JSON.stringify({
                fps: persistable.fps,
                totalFrames: persistable.totalFrames,
                loop: persistable.loop,
                cels: persistable.cels,
                trackId: persistable.trackId,
                otherTracks: persistable.otherTracks,
                audioClips: persistable.audioClips,
                camera: persistable.camera,
                motions: persistable.motions,
                symbols: persistable.symbols,
                onionSkin: persistable.onionSkin,
              })
            : 'disabled';
          lastSyncedNativeAnimSigRef.current = { docId, sig, timeline };
          if (synced.docId !== docId || synced.sig !== sig) {
            void syncNativeDocumentMeta(docId, { animationTimeline: persistable }).catch(() => {});
          }
        }
      }
    },
    []
  );

  const handleUpdateAnimationTimeline = useCallback(
    (nextTimeline: AnimationTimeline | null) => {
      const beforeTl = activeAnimationTimeline ?? null;
      let timeline = nextTimeline;
      if (activeDocumentId && !beforeTl && nextTimeline) {
        timeline = restoreParkedAnimationTimeline(activeDocumentId, nextTimeline, layerMgr.layers);
      } else if (activeDocumentId && beforeTl && !nextTimeline) {
        parkAnimationTimeline(activeDocumentId, beforeTl);
      }
      const diff = analyzeAnimationTimelineDiff(beforeTl, timeline);
      applyAnimationTimelineState(timeline, diff.changed);
      if (diff.changed) {
        pushHistoryStepRef.current?.(
          'animation',
          diff.label,
          null,
          null,
          layerMgr.activeLayerId || '',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          {
            beforeAnimationTimeline: cloneAnimationTimelineForHistory(beforeTl),
            afterAnimationTimeline: cloneAnimationTimelineForHistory(timeline),
            ...(diff.coalesceKey ? { coalesceKey: diff.coalesceKey } : {}),
          }
        );
      }
    },
    [
      activeAnimationTimeline,
      activeDocumentId,
      applyAnimationTimelineState,
      layerMgr.activeLayerId,
      layerMgr.layers,
    ]
  );

  const createDrawingLayer = useCallback(
    (id: string, name: string): LayerItem => ({
      id,
      name,
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      collapsed: false,
      parentId: null,
      expressionColor:
        colorMode === 'monochrome' ? 'monochrome' : colorMode === 'grayscale' ? 'gray' : 'color',
      monoThreshold: 128,
      monoExpressBlack: true,
      monoExpressWhite: true,
    }),
    [colorMode]
  );

  /** Changes layers and timeline together, in one undo step */
  const applyAnimationLayerChange = useCallback(
    (change: Omit<SymbolChange, 'symbolId'>, historyLabel: string) => {
      const { activeLayerId, duplicates } = change;
      layerMgr.layersRef.current = change.layers;
      layerMgr.setLayers(change.layers);
      layerMgr.setActiveLayerId(activeLayerId);
      if (activeDocumentId) {
        void syncNativeLayers(activeDocumentId, change.layers, activeLayerId, {
          recordHistory: true,
          historyLabel,
          ...(duplicates ? { duplicates } : {}),
          documentStateDelta: {
            beforeAnimationTimeline: cloneAnimationTimelineForHistory(activeAnimationTimeline),
            afterAnimationTimeline: cloneAnimationTimelineForHistory(change.timeline),
          },
        })
          .then(() => duplicates?.forEach(([, id]) => layerMgr.updateLayerThumbnail(id, true)))
          .catch(() => {});
      }
      applyAnimationTimelineState(change.timeline, true);
    },
    [activeAnimationTimeline, activeDocumentId, applyAnimationTimelineState, layerMgr]
  );

  const handleCollectCels = useCallback(() => {
    if (!activeAnimationTimeline) return;
    const layers = layerMgr.layersRef.current;
    const folder = planCelFolder(layers, activeAnimationTimeline);
    if (folder.members.length === 0) return;
    applyAnimationLayerChange(
      {
        layers: createCelFolder(layers, folder),
        timeline: activeAnimationTimeline,
        activeLayerId: layerMgr.activeLayerId,
      },
      t('Collect Cels in Folder')
    );
  }, [activeAnimationTimeline, applyAnimationLayerChange, layerMgr]);

  const handleAddCelTrack = useCallback(() => {
    if (!activeAnimationTimeline) return;
    const change = addCelTrack(layerMgr.layersRef.current, activeAnimationTimeline);
    if (change) applyAnimationLayerChange(change, t('Add Animation Track'));
  }, [activeAnimationTimeline, applyAnimationLayerChange, layerMgr]);

  const handleAddAnimationCel = useCallback(
    (frameIndex: number, options?: { silent?: boolean }) => {
      const beforeLayers = layerMgr.layersRef.current;
      const beforeActiveLayerId = layerMgr.activeLayerId;
      const beforeTl = activeAnimationTimeline ?? null;
      const baseTl =
        beforeTl ||
        restoreParkedAnimationTimeline(
          useDocumentStore.getState().activeDocumentId,
          createDefaultAnimationTimeline(beforeLayers),
          beforeLayers
        );
      const validLayerIds = new Set(beforeLayers.map((l) => l.id));

      const newLayerId = `layer-cel-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const inserted = insertCelAtPlayhead(baseTl, frameIndex, newLayerId, validLayerIds);
      if (!inserted) {
        if (!options?.silent) {
          showToast(t('Timeline is full (max {max} frames)', { max: MAX_ANIMATION_FRAMES }));
        }
        return undefined;
      }

      const targetFrame = inserted.insertedStartFrame;
      const newCelLayer = createDrawingLayer(
        newLayerId,
        t('Cel Frame {n}', { n: targetFrame + 1 })
      );
      const nextTl = inserted.timeline;
      const historyLabel = inserted.wasSplit
        ? t('Split Cel at Frame {n}', { n: targetFrame + 1 })
        : t('Add Cel Frame {n}', { n: targetFrame + 1 });

      if (useUiStore.getState().appSettings.groupAnimationCels || baseTl.trackId) {
        const layers = addCelLayer(beforeLayers, newCelLayer, planCelFolder(beforeLayers, baseTl));
        applyAnimationLayerChange(
          { layers, timeline: nextTl, activeLayerId: newLayerId },
          historyLabel
        );
      } else {
        if (activeDocumentId) {
          void addNativeLayer(activeDocumentId, newCelLayer, 0, true);
        }

        const nextLayers = [newCelLayer, ...beforeLayers];
        layerMgr.layersRef.current = nextLayers;
        layerMgr.setLayers(nextLayers);
        layerMgr.setActiveLayerId(newLayerId);

        applyAnimationTimelineState(nextTl, true);

        pushHistoryStepRef.current?.(
          'animation',
          historyLabel,
          null,
          null,
          newLayerId,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          createLayerTreeSnapshotDelta(beforeLayers, nextLayers, beforeActiveLayerId, newLayerId),
          {
            beforeAnimationTimeline: cloneAnimationTimelineForHistory(beforeTl),
            afterAnimationTimeline: cloneAnimationTimelineForHistory(nextTl),
          }
        );
      }

      if (!options?.silent) {
        showToast(
          inserted.wasSplit
            ? t('Cel split at frame {n}', { n: targetFrame + 1 })
            : t('Cel added for frame {n}', { n: targetFrame + 1 })
        );
      }
      return newCelLayer;
    },
    [
      activeAnimationTimeline,
      activeDocumentId,
      applyAnimationLayerChange,
      applyAnimationTimelineState,
      createDrawingLayer,
      layerMgr,
      showToast,
    ]
  );

  const handleAnimationCelAction = useCallback(
    (mode: AnimationCelInsertMode, targetFrame: number) => {
      const beforeLayers = layerMgr.layersRef.current;
      const beforeActiveLayerId = layerMgr.activeLayerId;
      const beforeTl = activeAnimationTimeline ?? null;
      if (!beforeTl) return;

      const validLayerIds = new Set(beforeLayers.map((l) => l.id));
      const targetSpan = getCelSpanAtFrame(beforeTl, targetFrame, validLayerIds);
      if (!targetSpan) return;

      const isDuplicate = mode.startsWith('duplicate-');
      const sourceIdx = beforeLayers.findIndex((l) => l.id === targetSpan.layerId);
      const sourceLayer = sourceIdx >= 0 ? beforeLayers[sourceIdx] : undefined;
      if (isDuplicate && !sourceLayer) return;

      const newLayerId = `layer-cel-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const result = applyCelInsertAction(beforeTl, targetFrame, mode, newLayerId, validLayerIds);
      if (!result) {
        if (mode === 'add-after' || mode === 'duplicate-after') {
          showToast(t('Timeline is full (max {max} frames)', { max: MAX_ANIMATION_FRAMES }));
        }
        return;
      }

      const insertedFrameNum = result.insertedStartFrame + 1;
      const historyLabel = isDuplicate
        ? result.wasSplit
          ? t('Duplicate & Split Cel at Frame {n}', { n: insertedFrameNum })
          : t('Duplicate Cel at Frame {n}', { n: insertedFrameNum })
        : result.wasSplit
          ? t('Split Cel at Frame {n}', { n: insertedFrameNum })
          : t('Add Cel Frame {n}', { n: insertedFrameNum });
      const toastMsg = isDuplicate
        ? result.wasSplit
          ? t('Cel duplicated and split at frame {n}', { n: insertedFrameNum })
          : t('Cel duplicated at frame {n}', { n: insertedFrameNum })
        : result.wasSplit
          ? t('Cel split at frame {n}', { n: insertedFrameNum })
          : t('Cel added for frame {n}', { n: insertedFrameNum });
      let nextLayers: LayerItem[];

      if (isDuplicate && sourceLayer) {
        const clonedLayer: LayerItem = {
          ...sourceLayer,
          id: newLayerId,
          name: t('{name} Copy', { name: sourceLayer.name }),
          vectorStrokes: sourceLayer.vectorStrokes
            ? JSON.parse(JSON.stringify(sourceLayer.vectorStrokes))
            : undefined,
          comicFrames: sourceLayer.comicFrames
            ? JSON.parse(JSON.stringify(sourceLayer.comicFrames))
            : undefined,
          textData: sourceLayer.textData ? JSON.parse(JSON.stringify(sourceLayer.textData)) : undefined,
          adjustmentData: sourceLayer.adjustmentData
            ? JSON.parse(JSON.stringify(sourceLayer.adjustmentData))
            : undefined,
          styles: sourceLayer.styles ? JSON.parse(JSON.stringify(sourceLayer.styles)) : undefined,
        };
        nextLayers = [...beforeLayers];
        nextLayers.splice(sourceIdx, 0, clonedLayer);
        if (activeDocumentId) {
          const defaultRustCopyName = `${sourceLayer.name} Copy`;
          void duplicateNativeLayer(activeDocumentId, sourceLayer.id, newLayerId, true).then(() => {
            if (clonedLayer.name !== defaultRustCopyName) {
              void updateNativeLayer(activeDocumentId, newLayerId, {
                name: clonedLayer.name,
                recordHistory: false,
              });
            }
            layerMgr.updateLayerThumbnail(newLayerId, true);
          });
        }
      } else {
        const newCelLayer = createDrawingLayer(
          newLayerId,
          t('Cel Frame {n}', { n: insertedFrameNum })
        );
        if (useUiStore.getState().appSettings.groupAnimationCels || beforeTl.trackId) {
          const folder = planCelFolder(beforeLayers, beforeTl);
          applyAnimationLayerChange(
            {
              layers: addCelLayer(beforeLayers, newCelLayer, folder),
              timeline: result.timeline,
              activeLayerId: newLayerId,
            },
            historyLabel
          );
          showToast(toastMsg);
          return;
        }
        nextLayers = [newCelLayer, ...beforeLayers];
        if (activeDocumentId) {
          void addNativeLayer(activeDocumentId, newCelLayer, 0, true);
        }
      }

      layerMgr.layersRef.current = nextLayers;
      layerMgr.setLayers(nextLayers);
      layerMgr.setActiveLayerId(newLayerId);

      const nextTl = result.timeline;
      applyAnimationTimelineState(nextTl, true);

      pushHistoryStepRef.current?.(
        'animation',
        historyLabel,
        null,
        null,
        newLayerId,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        createLayerTreeSnapshotDelta(beforeLayers, nextLayers, beforeActiveLayerId, newLayerId),
        {
          beforeAnimationTimeline: cloneAnimationTimelineForHistory(beforeTl),
          afterAnimationTimeline: cloneAnimationTimelineForHistory(nextTl),
        }
      );

      showToast(toastMsg);
    },
    [
      activeAnimationTimeline,
      activeDocumentId,
      applyAnimationLayerChange,
      applyAnimationTimelineState,
      createDrawingLayer,
      layerMgr,
      showToast,
    ]
  );

  /** Makes a symbol or adds a drawing to one. Layers and timeline change in the same undo step. */
  const handleSymbolAction = useCallback(
    (action: SymbolAction): string | null => {
      const beforeTl = activeAnimationTimeline;
      const layers = layerMgr.layersRef.current;
      if (!beforeTl || !activeDocumentId) return null;
      const createId = () =>
        `layer-drawing-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
      const change =
        action.type === 'create'
          ? createSymbol(layers, beforeTl, action.layerId)
          : action.type === 'add'
            ? addSymbolDrawing(
                layers,
                beforeTl,
                action.symbolId,
                createDrawingLayer(createId(), getNewDrawingName(layers, action.symbolId))
              )
            : duplicateSymbolDrawing(layers, beforeTl, action.symbolId, action.drawingId, createId);
      if (!change) return null;

      applyAnimationLayerChange(
        change,
        action.type === 'create'
          ? t('Create Symbol')
          : action.type === 'add'
            ? t('Add Drawing')
            : t('Duplicate Drawing')
      );
      return change.symbolId;
    },
    [
      activeAnimationTimeline,
      activeDocumentId,
      applyAnimationLayerChange,
      createDrawingLayer,
      layerMgr,
    ]
  );

  const handleDeleteAnimationCel = useCallback(
    (frameIndex: number) => {
      if (!activeAnimationTimeline) return;
      const beforeLayers = layerMgr.layersRef.current;
      const beforeActiveLayerId = layerMgr.activeLayerId;
      const beforeTl = activeAnimationTimeline;
      const removedCelId = beforeTl.cels[frameIndex];
      const validLayerIds = new Set(beforeLayers.map((l) => l.id));
      const nextTl = removeCelSpanAtFrame(beforeTl, frameIndex, validLayerIds);

      // If the removed cel's layer is no longer referenced by any other frame (and is not
      // the Background paper layer), delete it from the layer stack so it doesn't stay
      // orphaned and permanently visible at 100% opacity across all frames.
      const stillReferencedElsewhere = Boolean(
        removedCelId && getAllCelIds(nextTl).has(removedCelId)
      );
      const removedLayer = removedCelId
        ? beforeLayers.find((l) => l.id === removedCelId)
        : undefined;
      const shouldRemoveLayer = Boolean(
        removedLayer &&
          !stillReferencedElsewhere &&
          !isBackgroundLayerId(removedLayer.id) &&
          removedLayer.name.trim().toLowerCase() !== 'background' &&
          beforeLayers.length > 1
      );
      // The engine refuses to delete a locked layer, so the cel has to stay too
      const lockReason = shouldRemoveLayer ? getEffectiveLockReason(beforeLayers, removedCelId) : null;
      if (lockReason) {
        showToast(lockReason === 'group' ? t('Group is locked') : t('Layer is locked'));
        return;
      }

      let nextLayers = beforeLayers;
      let nextActiveLayerId = beforeActiveLayerId;
      let layerTreeDelta: LayerTreeDelta | undefined;

      if (shouldRemoveLayer && removedCelId) {
        nextLayers = beforeLayers.filter((l) => l.id !== removedCelId);
        layerMgr.layersRef.current = nextLayers;
        layerMgr.setLayers(nextLayers);
        if (beforeActiveLayerId === removedCelId) {
          const fallbackLayer =
            nextLayers.find((l) => l.type === 'raster' && !isBackgroundLayerId(l.id)) ||
            nextLayers[0];
          nextActiveLayerId = fallbackLayer?.id || '';
          layerMgr.setActiveLayerId(nextActiveLayerId);
        }
        if (activeDocumentId) {
          void deleteNativeLayer(activeDocumentId, removedCelId, false);
        }
        layerTreeDelta = createLayerTreeSnapshotDelta(
          beforeLayers,
          nextLayers,
          beforeActiveLayerId,
          nextActiveLayerId
        );
      }

      applyAnimationTimelineState(nextTl, true);
      pushHistoryStepRef.current?.(
        'animation',
        t('Remove Cel Frame {n}', { n: frameIndex + 1 }),
        null,
        null,
        nextActiveLayerId || '',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        layerTreeDelta,
        {
          beforeAnimationTimeline: cloneAnimationTimelineForHistory(beforeTl),
          afterAnimationTimeline: cloneAnimationTimelineForHistory(nextTl),
        }
      );
      showToast(t('Cel removed from frame {n}', { n: frameIndex + 1 }));
    },
    [activeAnimationTimeline, activeDocumentId, applyAnimationTimelineState, layerMgr, showToast]
  );

  // Sync cel auto-created natively in Rust when drawing starts on an empty animation frame.
  // Keep this subscription strictly mounted on stable refs/setters (never the ephemeral `layerMgr`
  // object literal), otherwise every frame click / render tears down and re-registers the async
  // Tauri event listener and drops `native-engine://auto-created-cel` events mid-stroke!
  const activeAnimationTimelineRef = useRef(activeAnimationTimeline);
  activeAnimationTimelineRef.current = activeAnimationTimeline;
  const {
    layersRef: celSyncLayersRef,
    setLayers: celSyncSetLayers,
    setActiveLayerId: celSyncSetActiveLayerId,
  } = layerMgr;
  useEffect(() => {
    return subscribeNativeAutoCreatedCel((ev) => {
      const docStore = useDocumentStore.getState();
      const curDocId = docStore.activeDocumentId;
      if (curDocId && ev.docId && ev.docId !== curDocId) return;
      const hydrated = fromNativeLayerNodeMeta(ev.layer);
      const prevLayers = celSyncLayersRef.current;
      if (!prevLayers.some((l) => l.id === hydrated.id)) {
        const nextLayers = addCelLayer(prevLayers, hydrated, ev.folder);
        celSyncLayersRef.current = nextLayers;
        celSyncSetLayers(nextLayers);
      }
      celSyncSetActiveLayerId(hydrated.id);
      const curDoc = docStore.documents.find((d) => d.id === curDocId);
      const curTl =
        activeAnimationTimelineRef.current ??
        (curDoc?.animation !== undefined ? curDoc.animation : docStore.animationTimeline);
      if (curTl) {
        const nextTl = setFrameCel(curTl, ev.frameIndex, hydrated.id);
        activeAnimationTimelineRef.current = nextTl;
        applyAnimationTimelineState(nextTl, true);
      }
    });
  }, [applyAnimationTimelineState, celSyncLayersRef, celSyncSetLayers, celSyncSetActiveLayerId]);

  // Canvas Navigation
  // Continuous Scroll — shared World-space clamp state: written by AppShell's
  // useNotebookContinuousScroll, read by useCanvasNavigation's clampPan.
  const notebookWorldClampRef = useRef<NotebookWorldClamp | null>(null);
  const nav = useCanvasNavigation({
    dimensions,
    activeDocumentId,
    appView,
    worldClampRef: notebookWorldClampRef,
  });

  const stableResetHistory = useCallback((targetDocumentId?: string) => {
    resetHistoryRef.current?.(targetDocumentId);
  }, []);

  // Multiplayer & Collaborative Layer Sync
  const collab = useCollabSync({
    hasOpenDocument,
    dimensions,
    colorMode,
    layers: layerMgr.layers,
    activeLayerId: layerMgr.activeLayerId,
    selectedLayerIds: layerMgr.selectedLayerIds,
    perspectiveRuler,
    straightRuler,
    animationTimeline: activeAnimationTimeline,
    pushHistoryStepRef,
    selectiveUndoRef,
    resetZoomAndCenter: nav.resetZoomAndCenter,
    navigation: nav.navigation,
    viewportRef: nav.viewportRef,
    resetHistory: stableResetHistory,
    setLayers: layerMgr.setLayers,
    setActiveLayerId: layerMgr.setActiveLayerId,
    toggleLock: layerMgr.toggleLock,
    addLayer: layerMgr.addLayer,
    addRemoteLayer: layerMgr.addRemoteLayer,
    deleteLayer: layerMgr.deleteLayer,
    deleteRemoteLayer: layerMgr.deleteRemoteLayer,
    applyRemoteLayerUpdate: layerMgr.applyRemoteLayerUpdate,
    applyRemoteLayerTree: layerMgr.applyRemoteLayerTree,
    applyRemoteMaskData: layerMgr.applyRemoteMaskData,
    deleteSelectedLayers: layerMgr.deleteSelectedLayers,
    groupSelectedLayers: layerMgr.groupSelectedLayers,
    syncRemoteDocument: layerMgr.syncRemoteDocument,
    resizeCanvas: layerMgr.resizeCanvas,
    renameLayer: layerMgr.renameLayer,
    toggleVisibility: layerMgr.toggleVisibility,
    setOpacity: layerMgr.setOpacity,
    clearActiveLayer: layerMgr.clearActiveLayer,
    updateLayerThumbnail: layerMgr.updateLayerThumbnail,
    showToast,
  });

  const stableFlushPendingHistoryTasks = useCallback(
    () => flushPendingHistoryTasksRef.current(),
    []
  );
  const stablePushHistoryStep = useCallback<PushHistoryStepFn>(
    (...args) => {
      pushHistoryStepRef.current?.(...args);
    },
    []
  );

  // The text tool is set up further down
  const finishOpenTextRef = useRef<() => LayerItem | undefined>(() => undefined);
  const finishOpenText = useCallback(() => finishOpenTextRef.current(), []);

  // Modular Selection & Transform Tools (mounted before useCanvasDrawing so selection is always synchronous)
  const selectionTools = useSelectionTools({
    dimensions,
    colorMode,
    layers: layerMgr.layers,
    activeLayer: layerMgr.activeLayer,
    activeLayerId: layerMgr.activeLayerId,
    selectedLayerIds: layerMgr.selectedLayerIds,
    flushPendingHistoryTasks: stableFlushPendingHistoryTasks,
    finishOpenText,
    updateLayerThumbnail: layerMgr.updateLayerThumbnail,
    pushHistoryStep: stablePushHistoryStep,
    onLayerMade: layerMgr.adoptEngineLayer,
    onSelectionClipboardUpdated: layerMgr.markSelectionCopied,
    showToast,
  });

  const handleCollabStrokeStart = useCallback(
    (
      strokeId: string,
      layerId: string,
      bs: import('./types/editor').BrushSettings,
      t: import('./types/editor').ToolType,
      startPt: import('./types/editor').Point,
      extras?: import('./hooks/drawing/types').CollabStrokeStartExtras
    ) => {
      if (multiplayerService.isConnected()) {
        multiplayerService.sendStrokeStart(strokeId, layerId, bs, t, startPt, extras);
      }
    },
    []
  );

  const handleCollabStrokeChunk = useCallback(
    (strokeId: string, pts: import('./types/editor').Point[]) => {
      if (multiplayerService.isConnected()) {
        multiplayerService.sendStrokeChunk(strokeId, pts);
      }
    },
    []
  );

  const handleCollabStrokeFinish = useCallback(
    (
      strokeId: string,
      layerId: string,
      endPt: import('./types/editor').Point,
      dirty?: import('./types/editor').DirtyRect,
      vectorStroke?: import('./types/editor').VectorStroke,
      options?: import('./hooks/drawing/types').CollabStrokeFinishOptions
    ) => {
      if (multiplayerService.isConnected()) {
        multiplayerService.sendStrokeFinish(strokeId, layerId, endPt, dirty, vectorStroke, options);
      }
    },
    []
  );

  const handleCollabCursorMove = useCallback(
    (x: number, y: number, isDrawing: boolean, t: import('./types/editor').ToolType) => {
      if (multiplayerService.isConnected()) {
        multiplayerService.sendCursor(x, y, isDrawing, t);
      }
    },
    []
  );

  // Auto-reset mask edit mode if active layer no longer has a mask
  const effectiveIsMaskMode =
    activeEditTarget === 'mask' &&
    Boolean(layerMgr.activeLayer?.hasMask || layerMgr.activeLayer?.maskCanvas);
  useEffect(() => {
    if (
      activeEditTarget === 'mask' &&
      !(layerMgr.activeLayer?.hasMask || layerMgr.activeLayer?.maskCanvas)
    ) {
      documentStoreActions.setActiveEditTarget('layer');
    }
  }, [activeEditTarget, layerMgr.activeLayer]);

  // Cancel transform session if all of its target layers were deleted.
  useEffect(() => {
    const ts = selectionTools.transformSession;
    if (!ts?.active) return;
    const targetIds = ts.layerIds && ts.layerIds.length > 0 ? ts.layerIds : [ts.layerId];
    const hasAnyTarget = targetIds.some((id) => layerMgr.layers.some((l) => l.id === id));
    if (!hasAnyTarget) {
      selectionTools.handleCancelTransform();
    }
  }, [selectionTools.transformSession, selectionTools.handleCancelTransform, layerMgr.layers]);

  const activeLayerIdForHistoryRef = useRef(layerMgr.activeLayerId);
  activeLayerIdForHistoryRef.current = layerMgr.activeLayerId;

  // Register ruler history recorder so perspective & straight ruler edits are undoable with Ctrl+Z
  useEffect(() => {
    documentStoreActions.setRulerHistoryRecorder((label, delta) => {
      const docId = useDocumentStore.getState().activeDocumentId;
      if (!docId) return;
      pushHistoryStepRef.current?.(
        'ruler',
        label,
        null,
        null,
        activeLayerIdForHistoryRef.current || '',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        delta
      );
      documentStoreActions.markDocumentDirty(docId, true);
    });
    return () => {
      documentStoreActions.setRulerHistoryRecorder(null);
    };
  }, []);

  const handleApplyDocumentStateDelta = useCallback(
    (delta: DocumentStateDelta, direction: 'undo' | 'redo') => {
      const activeId = useDocumentStore.getState().activeDocumentId;
      if (delta.beforeDimensions !== undefined || delta.afterDimensions !== undefined) {
        const targetDims = direction === 'undo' ? delta.beforeDimensions : delta.afterDimensions;
        if (targetDims) {
          documentStoreActions.setDimensions({ ...targetDims }, activeId);
          nav.resetZoomAndCenter(targetDims);
        }
      }
      if (delta.beforePerspectiveRuler !== undefined || delta.afterPerspectiveRuler !== undefined) {
        const targetPersp =
          direction === 'undo' ? delta.beforePerspectiveRuler : delta.afterPerspectiveRuler;
        documentStoreActions.setPerspectiveRuler(
          targetPersp
            ? {
                ...targetPersp,
                grid: { ...targetPersp.grid },
                vps: targetPersp.vps.map((vp) => ({ ...vp })),
              }
            : null,
          { recordHistory: false }
        );
      }
      if (delta.beforeStraightRuler !== undefined || delta.afterStraightRuler !== undefined) {
        const targetStraight =
          direction === 'undo' ? delta.beforeStraightRuler : delta.afterStraightRuler;
        documentStoreActions.setStraightRuler(targetStraight ? { ...targetStraight } : null, {
          recordHistory: false,
        });
      }
      if (
        delta.beforeAnimationTimeline !== undefined ||
        delta.afterAnimationTimeline !== undefined
      ) {
        const targetTl =
          direction === 'undo' ? delta.beforeAnimationTimeline : delta.afterAnimationTimeline;
        applyAnimationTimelineState(cloneAnimationTimelineForHistory(targetTl ?? null), false);
      }
      if (delta.beforeSelection !== undefined || delta.afterSelection !== undefined) {
        const targetSel = direction === 'undo' ? delta.beforeSelection : delta.afterSelection;
        selectionTools.restoreSelectionFromHistory(targetSel ?? null);
      }
      if (delta.beforeCanvasTexture !== undefined || delta.afterCanvasTexture !== undefined) {
        const targetTex =
          direction === 'undo' ? delta.beforeCanvasTexture : delta.afterCanvasTexture;
        const docId = useDocumentStore.getState().activeDocumentId;
        documentStoreActions.setCanvasTexture(targetTex ?? null, docId);
      }
    },
    [applyAnimationTimelineState, nav.resetZoomAndCenter, selectionTools.restoreSelectionFromHistory]
  );

  // Thin Canvas Drawing Dispatcher (reads tool & brushSettings from useToolStore without subscribing!)
  const drawing = useCanvasDrawing({
    dimensions,
    colorMode,
    disabled:
      !hasOpenDocument ||
      nav.isSpaceDown ||
      nav.isPanning ||
      nav.isRotating ||
      nav.isZoomDragging ||
      Boolean(selectionTools.transformSession?.active) ||
      ((collab.isConnected || collab.isReconnecting) && collab.myRole === 'viewer'),
    viewportRef: nav.viewportRef,
    pan: nav.pan,
    zoom: nav.zoom,
    rotation: nav.rotation,
    flipX: nav.flipX,
    flipY: nav.flipY,
    navigation: nav.navigation,
    activeLayerId: layerMgr.activeLayerId,
    activeSessionId: activeDocumentId,
    activeLayerLocked:
      (layerMgr.activeLayer?.locked ?? false) ||
      ((collab.isConnected || collab.isReconnecting) && !collab.canEditActiveLayer),
    activeLayerVisible: layerMgr.activeLayer
      ? layerMgr.isLayerEffectivelyVisible(layerMgr.activeLayer)
      : true,
    layers: hasOpenDocument ? layerMgr.layers : [],
    onUpdateLayerThumbnail: layerMgr.updateLayerThumbnail,
    onApplyLayerTreeDelta: layerMgr.applyLayerTreeDelta,
    onApplyDocumentStateDelta: handleApplyDocumentStateDelta,
    isMaskMode: effectiveIsMaskMode,
    onUpdateMaskThumbnail: layerMgr.updateMaskThumbnail,
    onCollabStrokeStart: handleCollabStrokeStart,
    onCollabStrokeChunk: handleCollabStrokeChunk,
    onCollabStrokeFinish: handleCollabStrokeFinish,
    onCollabCursorMove: handleCollabCursorMove,
    perspectiveRuler: hasOpenDocument ? perspectiveRuler : null,
    straightRuler: hasOpenDocument ? straightRuler : null,
    onActiveConstraintAxisChange: documentStoreActions.setActiveLockedAxis,
    selection: hasOpenDocument ? selectionTools.selection : null,
  });

  selectiveUndoRef.current = drawing.selectiveUndo;
  pushHistoryStepRef.current = drawing.pushHistoryStep;
  resetHistoryRef.current = drawing.resetHistory;
  flushPendingHistoryTasksRef.current = drawing.flushPendingHistoryTasks;

  // If the active layer switches mid-stroke (e.g. via shortcut or layer create/delete),
  // cleanly abort the in-progress stroke so it cannot stall or commit to the wrong layer.
  const prevStrokeLayerIdRef = useRef(layerMgr.activeLayerId);
  const abortActiveBrushStroke = drawing.abortActiveStroke;
  const brushIsDrawingRef = drawing.isDrawingRef;
  useEffect(() => {
    if (prevStrokeLayerIdRef.current !== layerMgr.activeLayerId) {
      prevStrokeLayerIdRef.current = layerMgr.activeLayerId;
      if (brushIsDrawingRef.current) {
        abortActiveBrushStroke();
      }
    }
  }, [layerMgr.activeLayerId, abortActiveBrushStroke, brushIsDrawingRef]);

  const handleUndo = useCallback(() => {
    if ((collab.isConnected || collab.isReconnecting) && collab.myRole === 'viewer') {
      showToast(t('Viewers have read-only access'));
      return;
    }
    if (
      useUiStore.getState().is3DLayerOpen &&
      useToolStore.getState().tool === '3d' &&
      scene3DBridge.canUndo?.()
    ) {
      if (scene3DBridge.undo?.()) {
        return;
      }
    }
    if (selectionTools.transformSession?.active) {
      selectionTools.handleCancelTransform();
      return;
    }
    void runConnectedHistoryStep({
      collabConnected: collab.isConnected,
      hasPeer: Boolean(collab.myPeer.id),
      selectiveSupported: drawing.selectiveUndoSupported,
      selective: () => drawing.selectiveUndo('local'),
      plain: () => drawing.undo(),
    }).then((undone) => {
      if (!undone) return;
      if (undone.conflictNotice) {
        showToast(undone.conflictNotice);
      }
      if (!multiplayerService.isConnected() || undone.syncedRemotely) return;
      if (undone.changedLayerIds && undone.changedLayerIds.length > 0) {
        for (const lid of undone.changedLayerIds) {
          multiplayerService.streamNativeLayerTiles(lid);
        }
      } else if (undone.strokeId) {
        multiplayerService.sendSelectiveUndo(undone.strokeId);
      }
    });
  }, [collab.isConnected, collab.isReconnecting, collab.myPeer.id, collab.myRole, drawing, selectionTools, showToast]);

  const handleRedo = useCallback(() => {
    if ((collab.isConnected || collab.isReconnecting) && collab.myRole === 'viewer') {
      showToast(t('Viewers have read-only access'));
      return;
    }
    if (
      useUiStore.getState().is3DLayerOpen &&
      useToolStore.getState().tool === '3d' &&
      scene3DBridge.canRedo?.()
    ) {
      if (scene3DBridge.redo?.()) {
        return;
      }
    }
    void runConnectedHistoryStep({
      collabConnected: collab.isConnected,
      hasPeer: Boolean(collab.myPeer.id),
      selectiveSupported: drawing.selectiveUndoSupported,
      selective: () => drawing.selectiveRedo('local'),
      plain: () => drawing.redo(),
    }).then((redone) => {
      if (!redone) return;
      if (redone.conflictNotice) {
        showToast(redone.conflictNotice);
      }
      if (!multiplayerService.isConnected() || redone.syncedRemotely) return;
      if (redone.changedLayerIds && redone.changedLayerIds.length > 0) {
        for (const lid of redone.changedLayerIds) {
          multiplayerService.streamNativeLayerTiles(lid);
        }
      }
    });
  }, [collab.isConnected, collab.isReconnecting, collab.myPeer.id, collab.myRole, drawing, showToast]);

  const getCanvasCoords = useCallback(
    (e: React.PointerEvent<HTMLElement> | PointerEvent) => {
      if (!nav.viewportRef.current) return { x: 0, y: 0 };
      const vRect = nav.viewportRef.current.getBoundingClientRect();
      return screenToCanvas(
        e.clientX,
        e.clientY,
        vRect,
        nav.navigation.panRef.current,
        nav.navigation.zoomRef.current,
        nav.navigation.rotationRef.current,
        dimensions,
        nav.navigation.flipXRef.current,
        nav.navigation.flipYRef.current
      );
    },
    [nav.viewportRef, nav.navigation, dimensions]
  );

  // Modular Shape, Fill, Eyedropper, Text, Frame Folder & Liquify Tools
  const shapeFillTools = useShapeAndFillTools({
    dimensions,
    colorMode,
    layers: layerMgr.layers,
    activeLayer: layerMgr.activeLayer,
    activeLayerId: layerMgr.activeLayerId,
    selectedLayerIds: layerMgr.selectedLayerIds,
    selection: selectionTools.selection,
    onCommitFloatingSelection: selectionTools.handleCommitFloatingSelection,
    flushPendingHistoryTasks: drawing.flushPendingHistoryTasks,
    isLayerEffectivelyVisible: layerMgr.isLayerEffectivelyVisible,
    getEffectiveOpacity: layerMgr.getEffectiveOpacity,
    getCanvasCoords,
    zoomRef: nav.navigation.zoomRef,
    setActiveLayerId: layerMgr.setActiveLayerId,
    upsertTextLayer: layerMgr.upsertTextLayer,
    createFrameFolder: layerMgr.createFrameFolder,
    divideFrameFolder: layerMgr.divideFrameFolder,
    deleteLayer: collab.handleDeleteLayer,
    updateLayerThumbnail: layerMgr.updateLayerThumbnail,
    pushHistoryStep: drawing.pushHistoryStep,
    showToast,
  });

  finishOpenTextRef.current = shapeFillTools.finishOpenText;

  // Frame tool Edit mode: reshape, move, extend, restyle and delete panels
  const frameEditTools = useFrameEditTool({
    dimensions,
    layers: layerMgr.layers,
    isLayerEffectivelyVisible: layerMgr.isLayerEffectivelyVisible,
    zoomRef: nav.navigation.zoomRef,
    getCanvasCoords,
    flushPendingHistoryTasks: drawing.flushPendingHistoryTasks,
    updateFrameFolders: layerMgr.updateFrameFolders,
    showToast,
  });

  // Modular Gradient Tool (Linear / Radial / Mesh)
  const gradientTools = useGradientTool({
    dimensions,
    colorMode,
    activeLayer: layerMgr.activeLayer,
    activeLayerId: layerMgr.activeLayerId,
    selection: selectionTools.selection,
    zoomRef: nav.navigation.zoomRef,
    flushPendingHistoryTasks: drawing.flushPendingHistoryTasks,
    isLayerEffectivelyVisible: layerMgr.isLayerEffectivelyVisible,
    getCanvasCoords,
    updateLayerThumbnail: layerMgr.updateLayerThumbnail,
    pushHistoryStep: drawing.pushHistoryStep,
    showToast,
  });

  // Modular Retouch Tools (Smudge / Blur / Dodge / Burn / Clone Stamp)
  const retouchTools = useRetouchTool({
    dimensions,
    colorMode,
    layers: layerMgr.layers,
    activeLayer: layerMgr.activeLayer,
    activeLayerId: layerMgr.activeLayerId,
    selection: selectionTools.selection,
    flushPendingHistoryTasks: drawing.flushPendingHistoryTasks,
    isLayerEffectivelyVisible: layerMgr.isLayerEffectivelyVisible,
    getEffectiveOpacity: layerMgr.getEffectiveOpacity,
    getCanvasCoords,
    updateLayerThumbnail: layerMgr.updateLayerThumbnail,
    pushHistoryStep: drawing.pushHistoryStep,
    showToast,
  });

  // Modular True Cubic Bézier Pen Tool
  const penTools = usePenTool({
    dimensions,
    colorMode,
    activeLayer: layerMgr.activeLayer,
    activeLayerId: layerMgr.activeLayerId,
    selection: selectionTools.selection,
    zoomRef: nav.navigation.zoomRef,
    flushPendingHistoryTasks: drawing.flushPendingHistoryTasks,
    isLayerEffectivelyVisible: layerMgr.isLayerEffectivelyVisible,
    getCanvasCoords,
    updateLayerThumbnail: layerMgr.updateLayerThumbnail,
    pushHistoryStep: drawing.pushHistoryStep,
    showToast,
  });

  // Tonal, Filter, Adjustment, Styles, Screentone & Expression Color Actions
  const tonalActions = useTonalAndFilterActions({
    hasOpenDocument,
    dimensions,
    colorMode,
    layers: layerMgr.layers,
    activeLayer: layerMgr.activeLayer,
    activeLayerId: layerMgr.activeLayerId,
    selection: selectionTools.selection,
    setActiveLayerId: layerMgr.setActiveLayerId,
    updateLayerThumbnail: layerMgr.updateLayerThumbnail,
    handleCommitFloatingSelection: selectionTools.handleCommitFloatingSelection,
    pushHistoryStepRef,
    addLayer: layerMgr.addLayer,
    pasteLayerFromCanvas: layerMgr.pasteLayerFromCanvas,
    addAdjustmentLayer: layerMgr.addAdjustmentLayer,
    updateAdjustmentData: layerMgr.updateAdjustmentData,
    updateLayerStyles: layerMgr.updateLayerStyles,
    previewLayerStyles: layerMgr.previewLayerStyles,
    fillScreentoneSelection: layerMgr.fillScreentoneSelection,
    applyExpressionColorOfPreview: layerMgr.applyExpressionColorOfPreview,
    applyLayerColorPermanently: layerMgr.applyLayerColorPermanently,
    convertLayer: layerMgr.convertLayer,
    showToast,
  });

  const clearSelectionWithoutHistory = useCallback(
    () => selectionTools.handleDeselect(false),
    [selectionTools.handleDeselect]
  );
  const getCurrentSelection = useCallback(
    () => selectionTools.selection,
    [selectionTools.selection]
  );

  // Document Lifecycle Operations
  const docLifecycle = useDocumentLifecycle({
    layers: layerMgr.layers,
    layersSessionId: layerMgr.layersSessionId,
    activeLayer: layerMgr.activeLayer,
    activeLayerId: layerMgr.activeLayerId,
    getEffectiveOpacity: layerMgr.getEffectiveOpacity,
    isLayerEffectivelyVisible: layerMgr.isLayerEffectivelyVisible,
    setActiveLayerId: layerMgr.setActiveLayerId,
    setLayers: layerMgr.setLayers,
    resetToNewCanvas: layerMgr.resetToNewCanvas,
    setDefaultToneFrequency: layerMgr.setDefaultToneFrequency,
    clearDocument: layerMgr.clearDocument,
    loadDocument: layerMgr.loadDocument,
    switchDocumentSession: layerMgr.switchDocumentSession,
    resizeCanvas: layerMgr.resizeCanvas,
    moveLayerContents: layerMgr.moveLayerContents,
    copyLayer: layerMgr.copyLayer,
    pasteLayer: layerMgr.pasteLayer,
    onDeselectAfterPaste: clearSelectionWithoutHistory,
    getSelection: getCurrentSelection,
    clearSelectionWithoutHistory,
    runAfterHistory: drawing.runAfterHistory,
    deleteLayer: collab.handleDeleteLayer,
    pasteLayerFromFile: layerMgr.pasteLayerFromFile,
    importImageFileAsLayer: layerMgr.importImageFileAsLayer,
    onStartTransformImportedLayer: selectionTools.handleStartTransformLayer,
    resetZoomAndCenter: nav.resetZoomAndCenter,
    resetHistory: drawing.resetHistory,
    pushHistoryStep: drawing.pushHistoryStep,
    applyAnimationTimeline: applyAnimationTimelineState,
    showToast,
  });

  // Connect the page manager to the document operations
  const projectHostRef = useRef(docLifecycle);
  projectHostRef.current = docLifecycle;
  useEffect(
    () =>
      projectManager.bindHost({
        openFilePaths: (paths) => projectHostRef.current.handleOpenFilePaths(paths),
        forceCloseDocument: (id) => projectHostRef.current.handleForceCloseDocument(id),
        saveDocument: (id) => projectHostRef.current.handleSaveDocumentById(id),
      }),
    []
  );

  const handleToggleReferenceLayer = useCallback(
    (layerId: string) => {
      if (collab.isConnected || collab.isReconnecting) {
        if (collab.myRole === 'viewer') {
          showToast(t('Viewers have read-only access'));
          return;
        }
        const perm = collab.canEditLayerById(layerId);
        if (!perm.allowed) {
          showToast(perm.reason ? localizeCollabMessage(perm.reason) : t('Layer is locked by its owner'));
          return;
        }
      }
      const beforeLayers = layerMgr.layersRef.current;
      const target = beforeLayers.find((l) => l.id === layerId);
      if (!target) return;
      const nextIsReference = !target.isReference;
      const nextLayers = beforeLayers.map((l) =>
        l.id === layerId ? { ...l, isReference: nextIsReference } : l
      );
      layerMgr.layersRef.current = nextLayers;
      layerMgr.setLayers(nextLayers);
      if (activeDocumentId) {
        void updateNativeLayer(activeDocumentId, layerId, {
          isReference: nextIsReference,
          recordHistory: true,
          historyLabel: t('Toggle Reference Layer'),
        }).catch(() => {});
      }
      pushHistoryStepRef.current?.(
        'layer',
        t('Toggle Reference Layer'),
        null,
        null,
        layerId,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        createLayerTreeSnapshotDelta(beforeLayers, nextLayers, layerMgr.activeLayerId, layerMgr.activeLayerId)
      );
      documentStoreActions.markDocumentDirty(activeDocumentId, true);
    },
    [
      activeDocumentId,
      collab.isConnected,
      collab.isReconnecting,
      collab.myRole,
      collab.canEditLayerById,
      layerMgr,
      showToast,
    ]
  );

  const handleToggleTone = useCallback(
    (layerId: string) => {
      if (selectionTools.selection?.floating) {
        selectionTools.handleCommitFloatingSelection();
      }
      layerMgr.toggleTone(layerId, selectionTools.selection);
    },
    [layerMgr.toggleTone, selectionTools]
  );

  const checkCollabLayerEdit = useCallback(
    (layerId: string): boolean => {
      if (!collab.isConnected && !collab.isReconnecting) return true;
      if (collab.myRole === 'viewer') {
        showToast(t('Viewers have read-only access'));
        return false;
      }
      const perm = collab.canEditLayerById(layerId);
      if (!perm.allowed) {
        showToast(perm.reason ? localizeCollabMessage(perm.reason) : t('Layer is locked by its owner'));
        return false;
      }
      return true;
    },
    [collab.isConnected, collab.isReconnecting, collab.myRole, collab.canEditLayerById, showToast]
  );

  const handleMergeSelectedLayers = useCallback(async () => {
    const docId = activeDocumentId;
    if (!docId) return;
    const ids = layerMgr.selectedLayerIds;
    if (collab.isConnected || collab.isReconnecting) {
      if (collab.myRole === 'viewer') {
        showToast(t('Viewers have read-only access'));
        return;
      }
      // Folder contents and layers clipped to a merged one are removed with it
      const removed = new Set(ids.flatMap((id) => [id, ...getFolderDescendantIds(layerMgr.layers, id)]));
      layerMgr.layers.forEach((layer, index) => {
        if (!removed.has(layer.id) || layer.clipped) return;
        for (let i = index - 1; i >= 0; i--) {
          const above = layerMgr.layers[i];
          if (above.parentId !== layer.parentId) continue;
          if (!above.clipped) break;
          removed.add(above.id);
        }
      });
      for (const id of removed) {
        const perm = collab.canDeleteLayerById(id);
        if (!perm.allowed) {
          showToast(perm.reason ? localizeCollabMessage(perm.reason) : t('Cannot merge a protected layer'));
          return;
        }
      }
    }
    if (selectionTools.selection?.floating) {
      await selectionTools.handleCommitFloatingSelection();
    }
    if (selectionTools.transformSession?.active) {
      await selectionTools.handleApplyTransform();
    }
    drawing.flushPendingHistoryTasks();
    try {
      const newLayerId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const snap = await mergeNativeLayers(docId, ids, newLayerId);
      if (!snap) {
        showToast(t('Could not merge the selected layers'));
        return;
      }
      const hydrated = snap.layers.map(fromNativeLayerNodeMeta);
      layerMgr.layersRef.current = hydrated;
      layerMgr.setLayers(hydrated);
      layerMgr.setActiveLayerId(newLayerId);
      void requestNativeThumbnails(docId, [newLayerId]);
      documentStoreActions.markDocumentDirty(docId, true);
      showToast(t('Merged selected layers'));
    } catch (err) {
      const code = String(err);
      if (code.includes('merge-layers:needs-two')) {
        showToast(t('Select at least two visible layers to merge'));
      } else if (code.includes('merge-layers:locked')) {
        showToast(t('Unlock the selected layers to merge them'));
      } else if (code.includes('merge-layers:clip-base')) {
        showToast(t('Also select the folder these layers are clipped to'));
      } else {
        console.warn('[MergeLayers] failed:', err);
        showToast(t('Could not merge the selected layers'));
      }
    }
  }, [
    activeDocumentId,
    collab.isConnected,
    collab.isReconnecting,
    collab.myRole,
    collab.canDeleteLayerById,
    layerMgr.selectedLayerIds,
    layerMgr.layers,
    layerMgr.layersRef,
    layerMgr.setLayers,
    layerMgr.setActiveLayerId,
    selectionTools,
    showToast,
  ]);

  const handleMergeDown = useCallback(
    (targetLayerId?: string) => {
      // Without a target (shortcut, menu, command bar) several selected layers are merged together
      if (!targetLayerId && layerMgr.selectedLayerIds.length > 1) {
        void handleMergeSelectedLayers();
        return;
      }
      const srcId = targetLayerId || layerMgr.activeLayerId;
      if (collab.isConnected || collab.isReconnecting) {
        if (collab.myRole === 'viewer') {
          showToast(t('Viewers have read-only access'));
          return;
        }
        const delPerm = collab.canDeleteLayerById(srcId);
        if (!delPerm.allowed) {
          showToast(delPerm.reason ? localizeCollabMessage(delPerm.reason) : t('Cannot merge a protected layer'));
          return;
        }
        const activeIdx = layerMgr.layers.findIndex((l) => l.id === srcId);
        const belowLayer =
          activeIdx >= 0
            ? layerMgr.layers.slice(activeIdx + 1).find((l) => l.type === 'raster')
            : undefined;
        if (belowLayer) {
          const belowPerm = collab.canEditLayerById(belowLayer.id);
          if (!belowPerm.allowed) {
            showToast(belowPerm.reason ? localizeCollabMessage(belowPerm.reason) : t('Target layer below is locked by its owner'));
            return;
          }
        }
      }
      const runMerge = () => {
        const res = layerMgr.mergeDown(srcId);
        if (res) {
          documentStoreActions.markDocumentDirty(activeDocumentId, true);
          autoActionStoreActions.recordStep('merge-down', t('Merge Down'));
          showToast(t('Merged layer down'));
        } else {
          showToast(t('Cannot merge down: need an unlocked raster layer below'));
        }
      };
      if (selectionTools.selection?.floating || selectionTools.transformSession?.active) {
        void (async () => {
          if (selectionTools.selection?.floating) {
            await selectionTools.handleCommitFloatingSelection();
          }
          if (selectionTools.transformSession?.active) {
            await selectionTools.handleApplyTransform();
          }
          runMerge();
        })();
        return;
      }
      runMerge();
    },
    [
      collab.isConnected,
      collab.isReconnecting,
      collab.myRole,
      collab.canDeleteLayerById,
      collab.canEditLayerById,
      layerMgr.activeLayerId,
      layerMgr.layers,
      layerMgr.mergeDown,
      layerMgr.selectedLayerIds,
      handleMergeSelectedLayers,
      activeDocumentId,
      selectionTools,
      showToast,
    ]
  );

  const handleMergeFolder = useCallback(
    async (folderId?: string) => {
      const targetId = folderId || layerMgr.activeLayerId;
      if (collab.isConnected || collab.isReconnecting) {
        if (collab.myRole === 'viewer') {
          showToast(t('Viewers have read-only access'));
          return;
        }
        if (targetId) {
          const perm = collab.canDeleteLayerById(targetId);
          if (!perm.allowed) {
            showToast(perm.reason ? localizeCollabMessage(perm.reason) : t('Cannot merge a protected folder'));
            return;
          }
        }
      }
      if (selectionTools.selection?.floating) {
        await selectionTools.handleCommitFloatingSelection();
      }
      if (selectionTools.transformSession?.active) {
        await selectionTools.handleApplyTransform();
      }
      const res = layerMgr.mergeFolder(folderId);
      if (res) {
        documentStoreActions.markDocumentDirty(activeDocumentId, true);
        autoActionStoreActions.recordStep('merge-folder', t('Merge Folder'));
        showToast(t('Merged folder into layer'));
      } else {
        showToast(t('Cannot merge folder: select an unlocked folder'));
      }
    },
    [
      collab.isConnected,
      collab.isReconnecting,
      collab.myRole,
      collab.canDeleteLayerById,
      layerMgr.activeLayerId,
      layerMgr.mergeFolder,
      activeDocumentId,
      selectionTools,
      showToast,
    ]
  );

  const handleAddDefaultFrameFolder = useCallback(() => {
    drawing.flushPendingHistoryTasks();
    const dpi = dimensions.dpi ?? 600;
    const defaultFrame = createDefaultPageFrame('', dimensions.width, dimensions.height, dpi, 15);
    const { folder, layerTreeDelta } = layerMgr.createFrameFolder(
      [defaultFrame],
      undefined,
      true,
      t('New Frame Border Folder')
    );
    drawing.pushHistoryStep(
      'frame',
      t('New Frame Border Folder'),
      null,
      null,
      folder.id,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      layerTreeDelta
    );
    autoActionStoreActions.recordStep('create-frame-folder', t('New Frame Border Folder'));
    showToast(t('Created Frame Border Folder'));
  }, [dimensions, layerMgr.createFrameFolder, drawing.flushPendingHistoryTasks, drawing.pushHistoryStep, showToast]);

  const handleRasterizeLayer = useCallback(
    (layerId: string) => {
      const ok = layerMgr.rasterizeLayer(layerId);
      if (ok) {
        autoActionStoreActions.recordStep('rasterize-layer', t('Rasterize Layer'));
        showToast(t('Layer rasterized'));
      } else {
        showToast(t('Only Text or Vector layers can be rasterized'));
      }
    },
    [layerMgr.rasterizeLayer, showToast]
  );

  // Auto-Action Recording Wrappers for common layer/filter commands
  const handleRecordedAddLayer = useCallback(
    (type: 'raster' | 'folder' | 'vector' = 'raster') => {
      collab.handleAddLayer(type);
      autoActionStoreActions.recordStep(
        type === 'folder' ? 'create-folder' : 'create-layer',
        type === 'folder'
          ? t('Create Folder')
          : type === 'vector'
            ? t('Create Vector Layer')
            : t('Create Layer')
      );
    },
    [collab.handleAddLayer]
  );

  const handleRecordedDuplicateLayer = useCallback(
    (id: string) => {
      if ((collab.isConnected || collab.isReconnecting) && collab.myRole === 'viewer') {
        showToast(t('Viewers have read-only access'));
        return;
      }
      layerMgr.duplicateLayer(id);
      autoActionStoreActions.recordStep('duplicate-layer', t('Duplicate Layer'));
    },
    [collab.isConnected, collab.isReconnecting, collab.myRole, layerMgr.duplicateLayer, showToast]
  );

  const handleRecordedSetBlendMode = useCallback(
    (id: string, blendMode: BlendMode, options?: { preview?: boolean }) => {
      if (!checkCollabLayerEdit(id)) return;
      layerMgr.setBlendMode(id, blendMode, options);
      if (!options?.preview) {
        autoActionStoreActions.recordStep(
          'set-blend-mode',
          t('Blend Mode: {mode}', { mode: tc('blendModeId', blendMode) }),
          { blendMode }
        );
      }
    },
    [checkCollabLayerEdit, layerMgr.setBlendMode]
  );

  const handleRecordedSetOpacity = useCallback(
    (id: string, opacity: number) => {
      collab.handleSetOpacity(id, opacity);
      autoActionStoreActions.recordStep(
        'set-opacity',
        t('Opacity: {percent}%', { percent: Math.round(opacity * 100) }),
        {
          opacity,
        }
      );
    },
    [collab.handleSetOpacity]
  );

  const handleRecordedToggleClipping = useCallback(
    (id: string) => {
      if (!checkCollabLayerEdit(id)) return;
      layerMgr.toggleClipping(id);
      autoActionStoreActions.recordStep('toggle-clipping', t('Toggle Clipping Mask'));
    },
    [checkCollabLayerEdit, layerMgr.toggleClipping]
  );

  const handleGuardedToggleAlphaLock = useCallback(
    (id: string) => {
      if (!checkCollabLayerEdit(id)) return;
      layerMgr.toggleAlphaLock(id);
    },
    [checkCollabLayerEdit, layerMgr.toggleAlphaLock]
  );

  const handleGuardedMoveLayer = useCallback(
    (id: string, direction: 'up' | 'down') => {
      if (!checkCollabLayerEdit(id)) return;
      layerMgr.moveLayer(id, direction);
    },
    [checkCollabLayerEdit, layerMgr.moveLayer]
  );

  const handleGuardedMoveLayerToFolder = useCallback(
    (layerId: string, targetFolderId: string | null) => {
      if (!checkCollabLayerEdit(layerId)) return;
      layerMgr.moveLayerToFolder(layerId, targetFolderId);
    },
    [checkCollabLayerEdit, layerMgr.moveLayerToFolder]
  );

  const handleGuardedReorderLayers = useCallback(
    (sourceId: string, targetId: string, position: 'above' | 'below' | 'inside') => {
      if (!checkCollabLayerEdit(sourceId)) return;
      layerMgr.reorderLayers(sourceId, targetId, position);
    },
    [checkCollabLayerEdit, layerMgr.reorderLayers]
  );

  // --- Layer stack navigation & quick toggles (CSP / Photoshop parity) ---
  const handleSelectAdjacentLayer = useCallback(
    (direction: 'up' | 'down') => {
      const nextId = getAdjacentVisibleLayerId(layerMgr.layers, layerMgr.activeLayerId, direction);
      if (!nextId || nextId === layerMgr.activeLayerId) return;
      layerMgr.setActiveLayerId(nextId);
      const name = layerMgr.layers.find((l) => l.id === nextId)?.name;
      if (name) showToast(t('Layer: {name}', { name }));
    },
    [layerMgr.layers, layerMgr.activeLayerId, layerMgr.setActiveLayerId, showToast]
  );

  const handleMoveActiveLayer = useCallback(
    (direction: 'up' | 'down') => {
      const id = layerMgr.activeLayerId;
      if (!id) return;
      if (!computeMoveLayerStep(layerMgr.layers, id, direction)) {
        showToast(
          direction === 'up' ? t('Layer is already at the top') : t('Layer is already at the bottom')
        );
        return;
      }
      handleGuardedMoveLayer(id, direction);
    },
    [layerMgr.activeLayerId, layerMgr.layers, handleGuardedMoveLayer, showToast]
  );

  const handleToggleActiveLayerProperty = useCallback(
    (prop: 'clipping' | 'alphaLock' | 'lock' | 'visibility') => {
      const layer = layerMgr.activeLayer;
      if (!layer) return;
      const id = layer.id;
      if (prop === 'clipping') {
        if (!checkCollabLayerEdit(id)) return;
        layerMgr.toggleClipping(id);
        autoActionStoreActions.recordStep('toggle-clipping', t('Toggle Clipping Mask'));
        showToast(layer.clipped ? t('Clipping: OFF') : t('Clipping: ON'));
      } else if (prop === 'alphaLock') {
        if (isFolderLikeLayer(layer)) return;
        if (!checkCollabLayerEdit(id)) return;
        layerMgr.toggleAlphaLock(id);
        showToast(
          layer.alphaLocked ? t('Lock Transparent Pixels: OFF') : t('Lock Transparent Pixels: ON')
        );
      } else if (prop === 'lock') {
        if ((collab.isConnected || collab.isReconnecting) && !checkCollabLayerEdit(id)) return;
        collab.handleToggleLock(id);
        showToast(layer.locked ? t('Layer unlocked') : t('Layer locked'));
      } else {
        collab.handleToggleVisibility(id);
      }
    },
    [
      layerMgr.activeLayer,
      layerMgr.toggleClipping,
      layerMgr.toggleAlphaLock,
      checkCollabLayerEdit,
      collab.isConnected,
      collab.isReconnecting,
      collab.handleToggleLock,
      collab.handleToggleVisibility,
      showToast,
    ]
  );

  const handleMergeVisibleToNewLayer = useCallback(async () => {
    if ((collab.isConnected || collab.isReconnecting) && collab.myRole === 'viewer') {
      showToast(t('Viewers have read-only access'));
      return;
    }
    const docId = activeDocumentId;
    if (!docId) return;
    if (selectionTools.selection?.floating) {
      await selectionTools.handleCommitFloatingSelection();
    }
    if (selectionTools.transformSession?.active) {
      await selectionTools.handleApplyTransform();
    }
    drawing.flushPendingHistoryTasks();
    try {
      if (isNativeCanvasActive()) {
        const newLayerId = `raster-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        const snap = await mergeNativeVisibleToNewLayer(docId, newLayerId, t('Merged Visible'));
        if (!snap) {
          showToast(t('Nothing visible to merge'));
          return;
        }
        const hydrated = snap.layers.map(fromNativeLayerNodeMeta);
        layerMgr.layersRef.current = hydrated;
        layerMgr.setLayers(hydrated);
        const mergedId = snap.activeLayerId || newLayerId;
        layerMgr.setActiveLayerId(mergedId);
        void requestNativeThumbnails(docId, [mergedId]);
        documentStoreActions.markDocumentDirty(docId, true);
        showToast(t('Merged visible layers into a new layer'));
        return;
      }

      const flat = await flattenNativeDocument(docId, { fillWhiteBackground: false });
      if (!flat || flat.width <= 0 || flat.height <= 0) {
        showToast(t('Nothing visible to merge'));
        return;
      }
      let hasVisiblePixels = false;
      for (let i = 3; i < flat.rgba.length; i += 4) {
        if (flat.rgba[i] > 0) {
          hasVisiblePixels = true;
          break;
        }
      }
      if (!hasVisiblePixels) {
        showToast(t('Nothing visible to merge'));
        return;
      }
      const canvas = new OffscreenCanvas(flat.width, flat.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.putImageData(new ImageData(flat.rgba, flat.width, flat.height), 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      const file = new File([blob], `${t('Merged Visible')}.png`, { type: 'image/png' });
      await layerMgr.importImageFileAsLayer(file);
      documentStoreActions.markDocumentDirty(docId, true);
      showToast(t('Merged visible layers into a new layer'));
    } catch (err) {
      console.warn('[MergeVisible] failed:', err);
      showToast(t('Could not merge visible layers'));
    }
  }, [
    collab.isConnected,
    collab.isReconnecting,
    collab.myRole,
    activeDocumentId,
    selectionTools,
    drawing.flushPendingHistoryTasks,
    layerMgr.layersRef,
    layerMgr.setLayers,
    layerMgr.setActiveLayerId,
    layerMgr.importImageFileAsLayer,
    showToast,
  ]);

  // --- Selection helpers with amount dialogs (menu items and toolbar buttons) ---
  const selectionAmountMemoryRef = useRef({ expand: 5, contract: 5, feather: 5 });
  const { handleExpandSelection, handleContractSelection, handleFeatherSelection } = selectionTools;
  const handlePromptSelectionAmount = useCallback(
    async (kind: 'expand' | 'contract' | 'feather') => {
      const titles = {
        expand: t('Expand Selection'),
        contract: t('Contract Selection'),
        feather: t('Feather Selection'),
      } as const;
      const value = await uiStoreActions.promptNumber({
        title: titles[kind],
        message:
          kind === 'feather'
            ? t('Soften the selection edge by this radius.')
            : kind === 'expand'
              ? t('Grow the selection outward by this amount.')
              : t('Shrink the selection inward by this amount.'),
        confirmLabel: t('Apply'),
        numberInput: {
          label: kind === 'feather' ? t('Radius') : t('Amount'),
          value: selectionAmountMemoryRef.current[kind],
          min: 1,
          max: 500,
          unit: t('px'),
        },
      });
      if (value === null) return;
      const amount = Math.round(value);
      selectionAmountMemoryRef.current[kind] = amount;
      if (kind === 'expand') handleExpandSelection(amount);
      else if (kind === 'contract') handleContractSelection(amount);
      else handleFeatherSelection(amount);
    },
    [handleExpandSelection, handleContractSelection, handleFeatherSelection]
  );
  const handlePromptExpandSelection = useCallback(
    () => void handlePromptSelectionAmount('expand'),
    [handlePromptSelectionAmount]
  );
  const handlePromptContractSelection = useCallback(
    () => void handlePromptSelectionAmount('contract'),
    [handlePromptSelectionAmount]
  );
  const handlePromptFeatherSelection = useCallback(
    () => void handlePromptSelectionAmount('feather'),
    [handlePromptSelectionAmount]
  );

  const handleCropToSelection = useCallback(() => {
    if ((collab.isConnected || collab.isReconnecting) && collab.myRole === 'viewer') {
      showToast(t('Viewers have read-only access'));
      return;
    }
    const b = selectionTools.selection?.bounds;
    if (!b || b.width < 1 || b.height < 1) {
      showToast(t('Make a selection first'));
      return;
    }
    const x0 = Math.max(0, Math.floor(b.x));
    const y0 = Math.max(0, Math.floor(b.y));
    const x1 = Math.min(dimensions.width, Math.ceil(b.x + b.width));
    const y1 = Math.min(dimensions.height, Math.ceil(b.y + b.height));
    if (x1 - x0 < 1 || y1 - y0 < 1) {
      showToast(t('Selection is outside the canvas'));
      return;
    }
    if (x0 === 0 && y0 === 0 && x1 === dimensions.width && y1 === dimensions.height) {
      showToast(t('Selection already covers the whole canvas'));
      return;
    }
    const runCrop = () => {
      docLifecycle.handleResizeCanvas({
        width: x1 - x0,
        height: y1 - y0,
        dpi: dimensions.dpi,
        scaleContent: false,
        offsetX: -x0,
        offsetY: -y0,
      });
      showToast(t('Cropped canvas to selection'));
    };
    if (selectionTools.selection?.floating || selectionTools.transformSession?.active) {
      void (async () => {
        if (selectionTools.selection?.floating) {
          await selectionTools.handleCommitFloatingSelection();
        }
        if (selectionTools.transformSession?.active) {
          await selectionTools.handleApplyTransform();
        }
        runCrop();
      })();
      return;
    }
    runCrop();
  }, [
    collab.isConnected,
    collab.isReconnecting,
    collab.myRole,
    selectionTools,
    dimensions,
    docLifecycle.handleResizeCanvas,
    showToast,
  ]);

  const handleGuardedToggleLayerColor = useCallback(
    (id: string) => {
      if (!checkCollabLayerEdit(id)) return;
      layerMgr.toggleLayerColor(id);
    },
    [checkCollabLayerEdit, layerMgr.toggleLayerColor]
  );

  const handleGuardedSetLayerColorLabel = useCallback(
    (id: string, colorLabel: LayerColorLabel) => {
      if (!checkCollabLayerEdit(id)) return;
      layerMgr.setLayerColorLabel(id, colorLabel);
    },
    [checkCollabLayerEdit, layerMgr.setLayerColorLabel]
  );

  const handleGuardedSetBackgroundColor = useCallback(
    (id: string, color: string) => {
      if (!checkCollabLayerEdit(id)) return;
      layerMgr.setBackgroundColor(id, color);
    },
    [checkCollabLayerEdit, layerMgr.setBackgroundColor]
  );

  const handleGuardedSoloLayer = useCallback(
    (id: string) => {
      if (!checkCollabLayerEdit(id)) return;
      layerMgr.toggleSoloLayer(id);
    },
    [checkCollabLayerEdit, layerMgr.toggleSoloLayer]
  );

  const handleGuardedAddLayerMask = useCallback(
    (...args: Parameters<typeof layerMgr.addLayerMask>) => {
      if (!checkCollabLayerEdit(args[0])) return;
      layerMgr.addLayerMask(...args);
    },
    [checkCollabLayerEdit, layerMgr.addLayerMask]
  );

  const handleGuardedRemoveLayerMask = useCallback(
    (...args: Parameters<typeof layerMgr.removeLayerMask>) => {
      const lockReason = getEffectiveLockReason(layerMgr.layers, args[0]);
      if (lockReason) {
        showToast(lockReason === 'group' ? t('Group is locked') : t('Layer is locked'));
        return;
      }
      if (!checkCollabLayerEdit(args[0])) return;
      layerMgr.removeLayerMask(...args);
    },
    [checkCollabLayerEdit, layerMgr.layers, layerMgr.removeLayerMask, showToast]
  );

  const handleGuardedToggleLayerMask = useCallback(
    (layerId: string) => {
      if (!checkCollabLayerEdit(layerId)) return;
      layerMgr.toggleLayerMask(layerId);
    },
    [checkCollabLayerEdit, layerMgr.toggleLayerMask]
  );

  const handleGuardedToggleMaskLinked = useCallback(
    (layerId: string) => {
      if (!checkCollabLayerEdit(layerId)) return;
      layerMgr.toggleMaskLinked(layerId);
    },
    [checkCollabLayerEdit, layerMgr.toggleMaskLinked]
  );

  const handleRecordedApplyFilter = useCallback(
    (type: FilterType, params?: import('./hooks/useTonalAndFilterActions').AnyFilterParams) => {
      tonalActions.handleApplyFilter(type, params);
      autoActionStoreActions.recordStep(
        'apply-filter',
        t('Filter: {type}', { type: td(FILTER_LABELS[type]) }),
        {
          filterType: type,
          ...(params || {}),
        }
      );
    },
    [tonalActions.handleApplyFilter]
  );

  const handleRecordedSetExpressionColor = useCallback(
    (id: string, mode: ExpressionColor) => {
      layerMgr.setLayerExpressionColor(id, mode);
      autoActionStoreActions.recordStep(
        'set-expression-color',
        t('Expression Color: {mode}', { mode: tc('expressionColorId', mode) }),
        { mode }
      );
    },
    [layerMgr.setLayerExpressionColor]
  );

  const handlePlayAutoAction = useCallback(
    async (action: AutoAction) => {
      if (!hasOpenDocument) return;
      autoActionStoreActions.setIsPlaying(true);
      const beforeAutoLayers = layerMgr.layers;
      const beforeAutoActiveId = layerMgr.activeLayerId;
      let currentLayerId = layerMgr.activeLayerId;
      let groupTargetLayerId = currentLayerId;
      let groupLayerTreeDelta: LayerTreeDelta | undefined;

      const ctx: AutoActionExecutionContext = {
        getActiveLayerId: () => currentLayerId,
        createLayer: (name, type = 'raster') => {
          const created = layerMgr.runWithoutLayerHistory(() =>
            layerMgr.addLayer(type, undefined, name, undefined, true)
          );
          currentLayerId = created.id;
          return created.id;
        },
        createFolder: (name) => {
          const created = layerMgr.runWithoutLayerHistory(() =>
            layerMgr.addLayer('folder', undefined, name, undefined, true)
          );
          currentLayerId = created.id;
          return created.id;
        },
        createFrameFolder: (name) => {
          const dpi = dimensions.dpi ?? 600;
          const df = createDefaultPageFrame('', dimensions.width, dimensions.height, dpi, 15);
          const { folder, layerTreeDelta } = layerMgr.createFrameFolder([df], name, true);
          if (!groupLayerTreeDelta) {
            groupLayerTreeDelta = {
              addedLayers: [...(layerTreeDelta.addedLayers || [])],
              insertBeforeLayerId: layerTreeDelta.insertBeforeLayerId,
              insertIndex: layerTreeDelta.insertIndex,
              beforeActiveLayerId: layerTreeDelta.beforeActiveLayerId,
              afterActiveLayerId: layerTreeDelta.afterActiveLayerId,
            };
          } else {
            groupLayerTreeDelta.addedLayers = [
              ...(layerTreeDelta.addedLayers || []),
              ...(groupLayerTreeDelta.addedLayers || []),
            ];
            groupLayerTreeDelta.afterActiveLayerId = layerTreeDelta.afterActiveLayerId;
          }
          currentLayerId = folder.id;
          return folder.id;
        },
        duplicateLayer: (id) => layerMgr.runWithoutLayerHistory(() => layerMgr.duplicateLayer(id)),
        deleteLayer: (id) => layerMgr.runWithoutLayerHistory(() => collab.handleDeleteLayer(id)),
        renameLayer: (id, name) => layerMgr.runWithoutLayerHistory(() => layerMgr.renameLayer(id, name)),
        setBlendMode: (id, blendMode) =>
          layerMgr.runWithoutLayerHistory(() => layerMgr.setBlendMode(id, blendMode)),
        setOpacity: (id, opacity) =>
          layerMgr.runWithoutLayerHistory(() => layerMgr.setOpacity(id, opacity)),
        setVisibility: (id) => layerMgr.runWithoutLayerHistory(() => layerMgr.toggleVisibility(id)),
        setClipping: (id, clipped) => {
          const existing = layerMgr.layersRef.current.find((l) => l.id === id);
          if (clipped === undefined || Boolean(existing?.clipped) !== clipped) {
            layerMgr.runWithoutLayerHistory(() => layerMgr.toggleClipping(id));
          }
        },
        setAlphaLock: (id) => layerMgr.runWithoutLayerHistory(() => layerMgr.toggleAlphaLock(id)),
        setExpressionColor: (id, mode) =>
          layerMgr.runWithoutLayerHistory(() => layerMgr.setLayerExpressionColor(id, mode)),
        setLayerColor: (id, enabled, color) => {
          layerMgr.runWithoutLayerHistory(() => {
            if (color) layerMgr.setLayerColor(id, color);
            const existing = layerMgr.layersRef.current.find((l) => l.id === id);
            if (Boolean(existing?.layerColorEnabled) !== enabled) {
              layerMgr.toggleLayerColor(id);
            }
          });
        },
        setTone: (id, enabled, opts) => {
          layerMgr.runWithoutLayerHistory(() => {
            const existing = layerMgr.layersRef.current.find((l) => l.id === id);
            if (Boolean(existing?.toneEnabled) !== enabled) {
              layerMgr.toggleTone(id);
            }
            layerMgr.setToneSettings(id, {
              ...(opts?.frequency !== undefined && { toneFrequency: opts.frequency }),
              ...(opts?.density !== undefined && {
                toneDensityType: 'specified' as const,
                toneDensity: opts.density,
              }),
              ...(opts?.angle !== undefined && { toneAngle: opts.angle }),
            });
          });
        },
        fillLayer: (id, color) => {
          groupTargetLayerId = id;
          void nativeSelectionFillColor({ color, layerId: id, docId: activeDocumentId }).then(() => {
            layerMgr.updateLayerThumbnail(id, true);
          });
        },
        clearLayer: (id) => {
          groupTargetLayerId = id;
          if (activeDocumentId) {
            const layer = layerMgr.layersRef.current.find((l) => l.id === id);
            // Rust refuses to clear a locked layer, so its strokes stay
            const strokes = layer?.locked ? undefined : layer?.vectorStrokes;
            if (layer && strokes) layer.vectorStrokes = [];
            void clearNativeLayer(activeDocumentId, id, true)
              .then(() => layerMgr.updateLayerThumbnail(id, true))
              .catch(() => {
                // The layer can have been replaced by a copy since
                const kept = layerMgr.layersRef.current.find((l) => l.id === id);
                if (kept && strokes) kept.vectorStrokes = [...strokes, ...(kept.vectorStrokes ?? [])];
              });
          }
        },
        mergeDown: () => {
          layerMgr.runWithoutLayerHistory(() => layerMgr.mergeDown());
        },
        mergeFolder: (folderId) => {
          layerMgr.runWithoutLayerHistory(() => layerMgr.mergeFolder(folderId));
        },
        rasterizeLayer: (id) => {
          layerMgr.runWithoutLayerHistory(() => layerMgr.rasterizeLayer(id));
        },
        applyFilter: (type, params) => {
          tonalActions.handleApplyFilter(
            type,
            params as unknown as import('./hooks/useTonalAndFilterActions').AnyFilterParams
          );
        },
        exportImage: () => {
          docLifecycle.handleExportImage();
        },
        endHistoryGroup: (label) => {
          const targetId = groupTargetLayerId || currentLayerId;
          const finalTreeDelta =
            groupLayerTreeDelta ??
            createLayerTreeSnapshotDelta(
              beforeAutoLayers,
              layerMgr.layersRef.current,
              beforeAutoActiveId,
              currentLayerId
            );
          drawing.pushHistoryStep(
            'auto-action',
            label,
            null,
            null,
            targetId,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            finalTreeDelta
          );
        },
      };

      try {
        const res = await executeAutoAction(action, ctx);
        if (res.errors.length > 0) {
          showToast(
            t('Auto Action "{name}" finished with {count} error(s)', {
              name: action.name,
              count: res.errors.length,
            })
          );
        } else {
          showToast(
            t('Played "{name}" ({count} steps)', {
              name: action.name,
              count: res.executedSteps,
            })
          );
        }
      } finally {
        autoActionStoreActions.setIsPlaying(false);
      }
    },
    [
      hasOpenDocument,
      activeDocumentId,
      layerMgr,
      dimensions,
      tonalActions.handleApplyFilter,
      docLifecycle.handleExportImage,
      drawing.pushHistoryStep,
      showToast,
    ]
  );

  // Time-lapse recording reactive toggle & keyframe capture on committed history steps
  const [isTimelapseRecording, setIsTimelapseRecording] = useState<boolean>(() =>
    globalTimelapseManager.isRecording(activeDocumentId)
  );
  useEffect(() => {
    setIsTimelapseRecording(globalTimelapseManager.isRecording(activeDocumentId));
    return globalTimelapseManager.subscribe(() => {
      setIsTimelapseRecording(globalTimelapseManager.isRecording(activeDocumentId));
    });
  }, [activeDocumentId]);

  const getTimelapseCaptureContext = useCallback((): TimelapseLiveCaptureContext => {
    const docState = useDocumentStore.getState();
    const uiState = useUiStore.getState();
    return {
      viewportElement: nav.viewportRef.current,
      camera: nav.navigation.getCameraState(),
      showCheckerboard: uiState.appSettings.showCheckerboard,
      valueCheckEnabled: docState.valueCheckEnabled,
      isDrawingActive: () => recoveryService.getIsDrawingActive(),
      documentName: docState.documentName,
    };
  }, [nav.viewportRef, nav.navigation]);

  const handleCaptureTimelapseNow = useCallback(() => {
    if (!activeDocumentId) return;
    globalTimelapseManager
      .captureKeyframe(
        activeDocumentId,
        layerMgr.layers,
        dimensions,
        true,
        getTimelapseCaptureContext()
      )
      .catch(() => {});
  }, [activeDocumentId, layerMgr.layers, dimensions, getTimelapseCaptureContext]);

  const handleToggleTimelapseRecording = useCallback(() => {
    if (!activeDocumentId) return;
    const docName = useDocumentStore.getState().documentName;
    const next = globalTimelapseManager.toggleRecording(activeDocumentId, docName);
    documentStoreActions.markDocumentDirty(activeDocumentId, true);
    if (next) {
      globalTimelapseManager
        .captureKeyframe(
          activeDocumentId,
          layerMgr.layers,
          dimensions,
          true,
          getTimelapseCaptureContext()
        )
        .catch(() => {});
      showToast(t('Time-lapse recording started (saved locally)'));
    } else {
      showToast(t('Time-lapse recording paused'));
    }
  }, [
    activeDocumentId,
    layerMgr.layers,
    dimensions,
    getTimelapseCaptureContext,
    showToast,
  ]);

  // Mark active document dirty & record time-lapse keyframe whenever a new history step is committed
  const lastHistoryMetaRef = useRef<{ docId: string | null; itemId: string | null }>({
    docId: null,
    itemId: null,
  });
  useEffect(() => {
    const safeHistoryList = Array.isArray(drawing.historyList) ? drawing.historyList : [];
    const currentItem =
      drawing.historyIndex >= 0 && drawing.historyIndex < safeHistoryList.length
        ? safeHistoryList[drawing.historyIndex]
        : undefined;
    const currentItemId = currentItem?.id ?? null;
    const prev = lastHistoryMetaRef.current;
    if (
      activeDocumentId &&
      prev.docId === activeDocumentId &&
      currentItemId &&
      currentItemId !== prev.itemId &&
      drawing.historyIndex > 0 &&
      currentItem?.type !== 'selection'
    ) {
      documentStoreActions.markDocumentDirty(activeDocumentId, true);
      if (globalTimelapseManager.isRecording(activeDocumentId)) {
        globalTimelapseManager
          .captureKeyframe(
            activeDocumentId,
            layerMgr.layers,
            dimensions,
            false,
            getTimelapseCaptureContext()
          )
          .catch(() => {});
      }
    }
    lastHistoryMetaRef.current = { docId: activeDocumentId, itemId: currentItemId };
  }, [
    activeDocumentId,
    drawing.historyList,
    drawing.historyIndex,
    layerMgr.layers,
    dimensions,
    getTimelapseCaptureContext,
  ]);

  // Unified Pointer Dispatcher reading tool imperatively from useToolStore.
  // Tracks which tool initiated the current pointer drag so a mid-drag tool switch
  // never leaves gradient/retouch/pen/selection/shape drag state stuck.
  const activePointerToolRef = useRef<ReturnType<typeof useToolStore.getState>['tool'] | null>(null);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, coalescedEvents?: PointerEvent[]) => {
      if (!hasOpenDocument || e.button !== 0) return;
      const tool = useToolStore.getState().tool;
      if (selectionTools.transformSession?.active) {
        if (tool === 'brush' || tool === 'decoration' || tool === 'eraser') {
          showToast(t('Transform active — press Enter to apply or Esc / Ctrl+Z to cancel'));
        }
        return;
      }

      // Collaborative role & owner-lock guard on canvas mutations
      if ((collab.isConnected || collab.isReconnecting) && tool !== 'pipette') {
        if (collab.myRole === 'viewer') {
          showToast(t('Viewers have read-only access'));
          return;
        }
        const editPerm = collab.canEditLayerById(layerMgr.activeLayerId);
        if (!editPerm.allowed) {
          showToast(editPerm.reason ? localizeCollabMessage(editPerm.reason) : t('Layer is locked by its owner'));
          return;
        }
      }

      activePointerToolRef.current = tool;

      // Auto-create a new frame cel when starting a drawing mutation on an empty animation frame
      // (non-native tools & web fallback; native DX12 brush strokes also handle this atomically in Rust).
      if (
        activeAnimationTimeline &&
        !activeAnimationTimeline.isPlaying &&
        !isInSymbol(activeAnimationTimeline, layerMgr.layersRef.current, layerMgr.activeLayerId) &&
        (tool === 'brush' ||
          tool === 'decoration' ||
          tool === 'eraser' ||
          tool === 'fill' ||
          tool === 'easy-fill' ||
          tool === 'gradient' ||
          tool === 'shape' ||
          tool === 'pen' ||
          tool === 'retouch')
      ) {
        const frameCelId = activeAnimationTimeline.cels[activeAnimationTimeline.currentFrame];
        const frameHasValidCel = Boolean(
          frameCelId && layerMgr.layersRef.current.some((l) => l.id === frameCelId)
        );
        if (!useUiStore.getState().appSettings.autoCreateAnimationCels) {
          if (
            isActiveLayerHiddenOnEmptyFrame(
              activeAnimationTimeline,
              layerMgr.activeLayerId,
              layerMgr.layersRef.current
            )
          ) {
            activePointerToolRef.current = null;
            showToast(t('This frame is empty. Add a cel or select another layer to draw here'));
            return;
          }
        } else if (!frameHasValidCel) {
          const activeId = layerMgr.activeLayerId;
          const activeLayerObj = layerMgr.activeLayer;
          const isHiddenOtherCel = getAllCelIds(activeAnimationTimeline).has(activeId);
          if (
            !activeLayerObj ||
            isHiddenOtherCel ||
            activeLayerObj.locked ||
            activeLayerObj.type === 'folder' ||
            isBackgroundLayerId(activeId)
          ) {
            handleAddAnimationCel(activeAnimationTimeline.currentFrame, { silent: true });
          }
        }
      }

      if (tool === 'brush' || tool === 'decoration' || tool === 'eraser') {
        const curLayer = layerMgr.activeLayer;
        if (curLayer?.type === 'text') {
          activePointerToolRef.current = null;
          showToast(t('Use Text/Object tool to edit, or Rasterize Layer to paint directly'));
          return;
        }
        if (curLayer?.type === 'frame-folder') {
          activePointerToolRef.current = null;
          showToast(t('Select a child layer inside the Frame Border Folder to draw'));
          return;
        }
        if (activeAnimationTimeline?.symbols?.some((s) => s.layerId === curLayer?.id)) {
          activePointerToolRef.current = null;
          showToast(t('Choose or add a drawing of the symbol to draw here'));
          return;
        }
        if (selectionTools.selection?.floating) {
          selectionTools.handleCommitFloatingSelection();
        }
        drawing.handlePointerDown(e, coalescedEvents);
        return;
      }

      // Compute canvas coords only for non-brush tools (avoids redundant getBoundingClientRect reflow on every brush touchdown!)
      const pt = getCanvasCoords(e);

      if (tool === 'gradient') {
        gradientTools.handleGradientPointerDown(e, pt);
        return;
      }

      if (tool === 'retouch') {
        retouchTools.handleRetouchPointerDown(e, pt);
        return;
      }

      if (tool === 'pen') {
        penTools.handlePenPointerDown(e, pt);
        return;
      }

      if (tool === 'frame' && frameEditTools.handleFrameEditPointerDown(e, pt)) return;
      if (selectionTools.handleSelectionPointerDown(e, pt)) return;
      shapeFillTools.handleShapeFillPointerDown(e, pt);
    },
    [
      hasOpenDocument,
      getCanvasCoords,
      selectionTools,
      drawing,
      gradientTools,
      retouchTools,
      penTools,
      frameEditTools,
      shapeFillTools,
      collab.isConnected,
      collab.isReconnecting,
      collab.myRole,
      collab.canEditLayerById,
      layerMgr.activeLayer,
      layerMgr.activeLayerId,
      layerMgr.layersRef,
      activeAnimationTimeline,
      handleAddAnimationCel,
      showToast,
    ]
  );

  const handlePointerMove = useCallback(
    (
      e: React.PointerEvent<HTMLElement>,
      coalescedEvents?: PointerEvent[],
      predictedEvents?: PointerEvent[]
    ) => {
      // Always dispatch pointer stat to update status bar and cursor ring,
      // regardless of tool or layer type. This ensures the cursor ring
      // updates on Vector Layer even when the tool is not brush/decoration/eraser.
      const pt = getCanvasCoords(e);
      window.dispatchEvent(
        new CustomEvent('canvas-pointer-stat', {
          detail: {
            x: Number.isFinite(pt.x) ? Math.round(pt.x) : null,
            y: Number.isFinite(pt.y) ? Math.round(pt.y) : null,
            pressure: 1,
            clientX: e.clientX,
            clientY: e.clientY,
          },
        })
      );

      if (drawing.isDrawingRef.current) {
        drawing.handlePointerMove(e, coalescedEvents, predictedEvents);
        return;
      }
      const tool = activePointerToolRef.current ?? useToolStore.getState().tool;
      if (tool === 'brush' || tool === 'decoration' || tool === 'eraser') {
        drawing.handlePointerMove(e, coalescedEvents, predictedEvents);
        return;
      }
      if (tool === 'gradient') {
        gradientTools.handleGradientPointerMove(e);
        return;
      }
      if (tool === 'retouch') {
        retouchTools.handleRetouchPointerMove(e);
        return;
      }
      if (tool === 'pen') {
        penTools.handlePenPointerMove(e);
        return;
      }
      if (tool === 'frame' && frameEditTools.handleFrameEditPointerMove(e)) return;
      if (shapeFillTools.handleShapeFillPointerMove(e, coalescedEvents)) return;
      selectionTools.handleSelectionPointerMove(
        getCanvasCoords(e),
        tool === 'select-lasso' ? coalescedEvents?.map((ev) => getCanvasCoords(ev)) : undefined
      );
    },
    [
      drawing,
      gradientTools,
      retouchTools,
      penTools,
      frameEditTools,
      shapeFillTools,
      selectionTools,
      getCanvasCoords,
    ]
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const startedTool = activePointerToolRef.current;
      activePointerToolRef.current = null;
      // Always finalize an active brush stroke even if tool changed mid-stroke (e.g. modifier/shortcut)
      // so drawing.isDrawingRef can never be left stranded true.
      if (drawing.isDrawingRef.current) {
        drawing.handlePointerUp(e);
        return;
      }
      const tool = startedTool ?? useToolStore.getState().tool;
      if (tool === 'brush' || tool === 'decoration' || tool === 'eraser') {
        drawing.handlePointerUp(e);
        return;
      }
      const pt = getCanvasCoords(e);
      if (tool === 'gradient') {
        gradientTools.handleGradientPointerUp(e, pt);
        return;
      }
      if (tool === 'retouch') {
        retouchTools.handleRetouchPointerUp(e);
        return;
      }
      if (tool === 'pen') {
        penTools.handlePenPointerUp(e);
        return;
      }
      if (tool === 'frame' && frameEditTools.handleFrameEditPointerUp(e)) return;
      if (selectionTools.handleSelectionPointerUp(pt, e)) return;
      shapeFillTools.handleShapeFillPointerUp(e, pt);
    },
    [
      drawing,
      gradientTools,
      retouchTools,
      penTools,
      frameEditTools,
      getCanvasCoords,
      selectionTools,
      shapeFillTools,
    ]
  );

  // A moved selection that still floats has no history entry yet, but undo puts it back.
  const canUndo =
    drawing.canUndo ||
    (is3DLayerOpen && canUndo3D) ||
    Boolean(selectionTools.selection?.floating);

  // Memoized Top Menu Bar Sections (independent of brush size & color)
  const menuSections = useAppMenuSections({
    onOpenCollabModal: collab.setIsHostModalOpen,
    hasOpenDocument,
    dimensions,
    layers: layerMgr.layers,
    activeLayer: layerMgr.activeLayer,
    activeLayerId: layerMgr.activeLayerId,
    selectedLayerIds: layerMgr.selectedLayerIds,
    selection: selectionTools.selection,
    canUndo,
    canRedo: drawing.canRedo || (is3DLayerOpen && canRedo3D),
    flipX: nav.flipX,
    flipY: nav.flipY,
    perspectiveRuler,
    straightRuler,
    softProofSettings,
    activeAnimationTimeline,
    clearCanvas: drawing.clearCanvas,
    handleUndo,
    redo: handleRedo,
    handleTriggerOpenFile: docLifecycle.handleTriggerOpenFile,
    handleTriggerImport3DFile: docLifecycle.handleTriggerImport3DFile,
    handleSave: docLifecycle.handleSave,
    handleSaveIncremental: docLifecycle.handleSaveIncremental,
    handleSaveAs: docLifecycle.handleSaveAs,
    handleExportImage: docLifecycle.handleExportImage,
    handleCutSelection: selectionTools.handleCutSelection,
    handleCopySelection: selectionTools.handleCopySelection,
    handleMoveSelectionToNewLayer: selectionTools.handleMoveSelectionToNewLayer,
    handleClearSelection: selectionTools.handleClearSelection,
    handleDeleteOutsideSelection: selectionTools.handleDeleteOutsideSelection,
    handleCopySelectedLayer: docLifecycle.handleCopySelectedLayer,
    handlePasteSelectedLayer: docLifecycle.handlePasteSelectedLayer,
    handleTriggerPasteFromFile: docLifecycle.handleTriggerPasteFromFile,
    handleDeleteSelectedLayer: docLifecycle.handleDeleteSelectedLayer,
    handleClearActiveLayer: collab.handleClearActiveLayer,
    handleStartTransform: selectionTools.handleStartTransform,
    handleDeselect: selectionTools.handleDeselect,
    handleFillSelectionColor: selectionTools.handleFillSelectionColor,
    handleOpenTonalModal: tonalActions.handleOpenTonalModal,
    handleApplyReverseGradient: tonalActions.handleApplyReverseGradient,
    handleSelectAll: selectionTools.handleSelectAll,
    handleInvertSelection: selectionTools.handleInvertSelection,
    handleExpandSelection: selectionTools.handleExpandSelection,
    handleContractSelection: selectionTools.handleContractSelection,
    handleFeatherSelection: selectionTools.handleFeatherSelection,
    handlePromptSelectionAmount,
    handleSelectLayerPixels: () => selectionTools.handleSelectLayerPixels(),
    handleCropToSelection,
    handleQuickTransformLayer: selectionTools.handleQuickTransformLayer,
    handleMergeVisibleToNewLayer: () => void handleMergeVisibleToNewLayer(),
    handleSelectAdjacentLayer,
    handleMoveActiveLayer,
    handleToggleActiveLayerProperty,
    rotateViewBy: nav.rotateBy,
    handleAddLayer: handleRecordedAddLayer,
    handleFillScreentone: tonalActions.handleFillScreentone,
    toggleTone: handleToggleTone,
    handleOpenAdjustmentModal: tonalActions.handleOpenAdjustmentModal,
    addLayerMask: layerMgr.addLayerMask,
    removeLayerMask: handleGuardedRemoveLayerMask,
    toggleLayerMask: layerMgr.toggleLayerMask,
    toggleMaskLinked: layerMgr.toggleMaskLinked,
    duplicateLayer: handleRecordedDuplicateLayer,
    handleMergeDown,
    handleMergeFolder,
    handleOpenLayerStylesModal: tonalActions.handleOpenLayerStylesModal,
    toggleLayerColor: layerMgr.toggleLayerColor,
    handleConvertLayer: tonalActions.handleConvertLayer,
    deleteLayer: collab.handleDeleteLayer,
    handleDeleteSelectedLayers: collab.handleDeleteSelectedLayers,
    handleOpenFilter: tonalActions.handleOpenFilter,
    zoomIn: nav.zoomIn,
    zoomOut: nav.zoomOut,
    resetZoomAndCenter: nav.resetZoomAndCenter,
    resetZoomTo100: nav.resetZoomTo100,
    resetRotation: nav.resetRotation,
    toggleFlipHorizontal: nav.toggleFlipHorizontal,
    toggleFlipVertical: nav.toggleFlipVertical,
    resetViewFlip: nav.resetViewFlip,
    handleUpdateAnimationTimeline,
    handleAddAnimationCel,
    handleAnimationCelAction,
    handleAddDefaultFrameFolder,
    handleRasterizeLayer,
    isTimelapseRecording,
    handleToggleTimelapseRecording,
    showToast,
  });

  const handleOpenCollabModal = useCallback(() => {
    collab.setIsHostModalOpen(true);
  }, [collab.setIsHostModalOpen]);

  const collabRoomOverlayProps = useMemo(
    () => ({
      isConnected: collab.isConnected,
      isReconnecting: collab.isReconnecting,
      connectionStatus: collab.connectionStatus,
      myRole: collab.myRole,
      hostInfo: collab.hostInfo,
      myPeer: collab.myPeer,
      peers: collab.peers,
      chatMessages: collab.chatMessages,
      unreadChatCount: collab.unreadChatCount,
      onSendChatMessage: collab.sendChatMessage,
      onChatVisibilityChange: collab.setChatVisible,
      followingPeerId: collab.followingPeerId,
      onToggleFollowPeer: collab.toggleFollowPeer,
      onStopFollowing: () => collab.stopFollowing(false),
      grabbingPeerId: collab.grabbingPeerId,
      onGrabPeerBrush: collab.grabPeerBrush,
      onTrySharedBrush: collab.trySharedBrush,
      onShareMyBrush: collab.shareMyBrush,
      activeGrabbedBrush: collab.activeGrabbedBrush,
      onSaveGrabbedBrush: () => {
        void collab.saveActiveGrabbedBrush();
      },
      onDismissGrabbedBrush: collab.dismissActiveGrabbedBrush,
      onOpenHostModal: handleOpenCollabModal,
      diagnostics: collab.diagnostics,
    }),
    [
      collab.isConnected,
      collab.isReconnecting,
      collab.connectionStatus,
      collab.myRole,
      collab.hostInfo,
      collab.myPeer,
      collab.peers,
      collab.chatMessages,
      collab.unreadChatCount,
      collab.sendChatMessage,
      collab.setChatVisible,
      collab.followingPeerId,
      collab.toggleFollowPeer,
      collab.stopFollowing,
      collab.grabbingPeerId,
      collab.grabPeerBrush,
      collab.trySharedBrush,
      collab.shareMyBrush,
      collab.activeGrabbedBrush,
      collab.saveActiveGrabbedBrush,
      collab.dismissActiveGrabbedBrush,
      collab.diagnostics,
      handleOpenCollabModal,
    ]
  );

  const canvasProps = useMemo(
    () => ({
      viewportRef: nav.viewportRef,
      onViewportReady: docLifecycle.handleViewportReady,
      zoom: nav.zoom,
      pan: nav.pan,
      rotation: nav.rotation,
      flipX: nav.flipX,
      flipY: nav.flipY,
      navigation: nav.navigation,
      isSpaceDown: nav.isSpaceDown,
      isShiftDown: nav.isShiftDown,
      isCtrlDown: nav.isCtrlDown,
      isAltDown: nav.isAltDown,
      heldModifierAction: nav.heldModifierAction,
      isRotateModifier: nav.isRotateModifier,
      isPanning: nav.isPanning,
      isRotating: nav.isRotating,
      isZoomDragging: nav.isZoomDragging,
      startPan: nav.startPan,
      startRotate: nav.startRotate,
      startZoomDrag: nav.startZoomDrag,
      onSampleColor: shapeFillTools.handleSampleColor,
      onUndo: handleUndo,
      onRedo: handleRedo,
      onFlipHorizontal: nav.toggleFlipHorizontal,
      isHovering: drawing.isHovering,
      cursorPos: drawing.cursorPos,
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onPointerCancel: drawing.handlePointerCancel,
      onPointerEnter: drawing.handlePointerEnter,
      onPointerLeave: drawing.handlePointerLeave,
      layers: layerMgr.layers,
      activeLayerId: layerMgr.activeLayerId,
      getEffectiveOpacity: layerMgr.getEffectiveOpacity,
      isLayerEffectivelyVisible: layerMgr.isLayerEffectivelyVisible,
      interactionRef: drawing.interactionRef,
      peers: collab.peers,
      peerCursorStore: collab.peerCursorStore,
      activePings: collab.activePings,
      selection: selectionTools.selection,
      onDeselect: selectionTools.handleDeselect,
      onTransformSelection: () => selectionTools.handleStartTransform('affine'),
      onFillScreentone: tonalActions.handleFillScreentone,
      onFillColor: selectionTools.handleFillSelectionColor,
      onClearSelection: selectionTools.handleClearSelection,
      onDeleteOutsideSelection: selectionTools.handleDeleteOutsideSelection,
      onCutSelection: selectionTools.handleCutSelection,
      onCopySelection: selectionTools.handleCopySelection,
      onPasteSelection: docLifecycle.handlePasteSelectedLayer,
      onMoveSelectionToNewLayer: selectionTools.handleMoveSelectionToNewLayer,
      onInvertSelection: selectionTools.handleInvertSelection,
      onExpandSelection: handlePromptExpandSelection,
      onContractSelection: handlePromptContractSelection,
      onFeatherSelection: handlePromptFeatherSelection,
      transformSession: selectionTools.transformSession,
      setTransformSession: selectionTools.setTransformSession,
      onApplyTransform: selectionTools.handleApplyTransform,
      onCancelTransform: selectionTools.handleCancelTransform,
      textSession: shapeFillTools.textSession,
      setTextSession: shapeFillTools.setTextSession,
      textDragPreview: shapeFillTools.textDragPreview,
      onConfirmText: shapeFillTools.handleConfirmText,
      onCancelText: shapeFillTools.handleCancelText,
      onDeleteText: shapeFillTools.handleDeleteText,
      onInsertRasterLayer: tonalActions.handleInsert3DRasterLayer,
      frameDragPreview: shapeFillTools.frameDragPreview,
      frameEditOverlay: frameEditTools.frameEditOverlay,
      shapeDragPreview: shapeFillTools.shapeDragPreview,
      quickShapePreview: drawing.quickShapePreview,
      lassoFillPreview: shapeFillTools.lassoFillPreview,
      fillAreaPreview: shapeFillTools.fillAreaPreview,
      gradientDragPreview: gradientTools.gradientDragPreview,
      gradientMesh: gradientTools.gradientMesh,
      gradientMeshMarqueeRect: gradientTools.gradientMeshMarqueeRect,
      isRotatingGradientMesh: gradientTools.isRotatingGradientMesh,
      onApplyGradientMesh: gradientTools.handleApplyGradientMesh,
      onCancelGradientMesh: gradientTools.handleCancelGradientMesh,
      onStartRotateGradientMesh: gradientTools.handleStartRotateGradientMesh,
      cloneSourceIndicator: retouchTools.cloneSourceIndicator,
      penSession: penTools.penSession,
      onCommitPenPath: penTools.handleCommitPenPath,
      onCancelPenPath: penTools.handleCancelPenPath,
      onToggleClosePenPath: penTools.handleClosePenPath,
      animationTimeline: activeAnimationTimeline,
      onUpdateAnimationTimeline: handleUpdateAnimationTimeline,
      onAddAnimationCel: handleAddAnimationCel,
      onAnimationCelAction: handleAnimationCelAction,
      onSymbolAction: handleSymbolAction,
      onCollectCels: handleCollectCels,
      onAddCelTrack: handleAddCelTrack,
      onDeleteAnimationCel: handleDeleteAnimationCel,
      onSelectCelLayer: layerMgr.setActiveLayerId,
      onRenameCelLayer: collab.handleRenameLayer,
      onApplyResizeCanvas: docLifecycle.handleResizeCanvas,
    }),
    [
      nav,
      docLifecycle.handleViewportReady,
      docLifecycle.handlePasteSelectedLayer,
      docLifecycle.handleResizeCanvas,
      drawing.isHovering,
      drawing.cursorPos,
      drawing.handlePointerEnter,
      drawing.handlePointerLeave,
      drawing.interactionRef,
      drawing.quickShapePreview,
      handlePointerDown,
      handlePointerMove,
      handlePointerUp,
      layerMgr.layers,
      layerMgr.activeLayerId,
      layerMgr.getEffectiveOpacity,
      layerMgr.isLayerEffectivelyVisible,
      layerMgr.setActiveLayerId,
      collab.peers,
      collab.peerCursorStore,
      collab.activePings,
      selectionTools,
      tonalActions.handleFillScreentone,
      tonalActions.handleInsert3DRasterLayer,
      shapeFillTools.textSession,
      shapeFillTools.setTextSession,
      shapeFillTools.textDragPreview,
      shapeFillTools.handleConfirmText,
      shapeFillTools.handleCancelText,
      shapeFillTools.handleDeleteText,
      shapeFillTools.frameDragPreview,
      frameEditTools.frameEditOverlay,
      shapeFillTools.shapeDragPreview,
      shapeFillTools.lassoFillPreview,
      shapeFillTools.fillAreaPreview,
      shapeFillTools.handleSampleColor,
      gradientTools.gradientDragPreview,
      gradientTools.gradientMesh,
      gradientTools.gradientMeshMarqueeRect,
      gradientTools.isRotatingGradientMesh,
      gradientTools.handleApplyGradientMesh,
      gradientTools.handleCancelGradientMesh,
      gradientTools.handleStartRotateGradientMesh,
      retouchTools.cloneSourceIndicator,
      penTools.penSession,
      penTools.handleCommitPenPath,
      penTools.handleCancelPenPath,
      penTools.handleClosePenPath,
      handleUndo,
      handleRedo,
      activeAnimationTimeline,
      handleUpdateAnimationTimeline,
      handleAddAnimationCel,
      handleAnimationCelAction,
      handleSymbolAction,
      handleCollectCels,
      handleAddCelTrack,
      handleDeleteAnimationCel,
    ]
  );

  const handleMarkActiveDocumentDirty = useCallback(() => {
    documentStoreActions.markDocumentDirty(activeDocumentId, true);
  }, [activeDocumentId]);

  const handleImportDropped3DModelFile = useCallback(
    (file: File) => {
      whenStageReady(() => scene3DBridge.loadFile?.(file));
      showToast(t('Imported 3D model "{name}"', { name: file.name }));
    },
    [showToast]
  );

  const externalFileDrop = useExternalFileDrop({
    enabled: hasOpenDocument && appView === 'workspace',
    is3DModeActive: is3DLayerOpen,
    importImageFileAsLayer: layerMgr.importImageFileAsLayer,
    importSvgFileAsVectorLayer: layerMgr.importSvgFileAsVectorLayer,
    import3DModelFile: handleImportDropped3DModelFile,
    onImageImported: selectionTools.handleStartTransformLayer,
    onMarkDirty: handleMarkActiveDocumentDirty,
    showToast,
  });

  return (
    <AppShell
      fileInputRef={docLifecycle.fileInputRef}
      pasteFileInputRef={docLifecycle.pasteFileInputRef}
      import3DFileInputRef={docLifecycle.import3DFileInputRef}
      handleFileInputChange={docLifecycle.handleFileInputChange}
      handlePasteFileInputChange={docLifecycle.handlePasteFileInputChange}
      handleImport3DFileInputChange={docLifecycle.handleImport3DFileInputChange}
      canUndo={canUndo}
      canRedo={drawing.canRedo || (is3DLayerOpen && canRedo3D)}
      handleUndo={handleUndo}
      redo={handleRedo}
      zoom={nav.zoom}
      zoomIn={nav.zoomIn}
      zoomOut={nav.zoomOut}
      resetZoomAndCenter={nav.resetZoomAndCenter}
      resetZoomTo100={nav.resetZoomTo100}
      rotation={nav.rotation}
      resetRotation={nav.resetRotation}
      flipX={nav.flipX}
      flipY={nav.flipY}
      toggleFlipHorizontal={nav.toggleFlipHorizontal}
      toggleFlipVertical={nav.toggleFlipVertical}
      resetViewFlip={nav.resetViewFlip}
      menuSections={menuSections}
      handleSelectDocument={docLifecycle.handleSelectDocument}
      handleCloseDocument={docLifecycle.handleCloseDocument}
      handleRenameDocument={docLifecycle.handleRenameDocument}
      handleSave={docLifecycle.handleSave}
      handleSaveIncremental={docLifecycle.handleSaveIncremental}
      handleSaveAs={docLifecycle.handleSaveAs}
      handleClearActiveLayer={collab.handleClearActiveLayer}
      handleMergeDown={handleMergeDown}
      isCollabConnected={collab.isConnected}
      isCollabReconnecting={collab.isReconnecting}
      collabPeerCount={collab.peers.length + 1}
      onOpenCollabModal={handleOpenCollabModal}
      collabRoomOverlayProps={collabRoomOverlayProps}
      handleTriggerOpenFile={docLifecycle.handleTriggerOpenFile}
      handleSelectWelcomeDocument={docLifecycle.handleSelectWelcomeDocument}
      handleOpenSavedDocument={docLifecycle.handleOpenSavedDocument}
      handleCreateNewCanvas={docLifecycle.handleCreateNewCanvas}
      showToast={showToast}
      canvasProps={canvasProps}
      notebookWorldClampRef={notebookWorldClampRef}
      historyList={drawing.historyList}
      historyIndex={drawing.historyIndex}
      jumpToHistoryIndex={drawing.jumpToHistoryIndex}
      layers={layerMgr.layers}
      activeLayerId={layerMgr.activeLayerId}
      selectedLayerIds={layerMgr.selectedLayerIds}
      setActiveLayerId={layerMgr.setActiveLayerId}
      toggleLayerSelection={layerMgr.toggleLayerSelection}
      handleGroupSelectedLayers={collab.handleGroupSelectedLayers}
      handleDeleteSelectedLayers={collab.handleDeleteSelectedLayers}
      handleAddLayer={handleRecordedAddLayer}
      duplicateLayer={handleRecordedDuplicateLayer}
      handleDeleteLayer={collab.handleDeleteLayer}
      handleToggleVisibility={collab.handleToggleVisibility}
      soloLayerId={layerMgr.soloLayerId}
      handleSoloLayer={handleGuardedSoloLayer}
      handleExitSoloLayer={layerMgr.exitSoloLayer}
      setLayerColorLabel={handleGuardedSetLayerColorLabel}
      setBackgroundColor={handleGuardedSetBackgroundColor}
      handleSetOpacity={handleRecordedSetOpacity}
      setBlendMode={handleRecordedSetBlendMode}
      toggleLock={collab.handleToggleLock}
      toggleOwnerLock={collab.handleToggleOwnerLock}
      toggleAlphaLock={handleGuardedToggleAlphaLock}
      toggleClipping={handleRecordedToggleClipping}
      toggleCollapse={layerMgr.toggleCollapse}
      handleRenameLayer={collab.handleRenameLayer}
      moveLayer={handleGuardedMoveLayer}
      moveLayerToFolder={handleGuardedMoveLayerToFolder}
      reorderLayers={handleGuardedReorderLayers}
      handleToggleReferenceLayer={handleToggleReferenceLayer}
      toggleTone={handleToggleTone}
      setToneSettings={layerMgr.setToneSettings}
      toggleLayerColor={handleGuardedToggleLayerColor}
      setLayerColor={layerMgr.setLayerColor}
      setLayerSubColor={layerMgr.setLayerSubColor}
      setLayerExpressionColor={handleRecordedSetExpressionColor}
      setLayerMonoThreshold={layerMgr.setLayerMonoThreshold}
      setLayerMonoExpressMode={layerMgr.setLayerMonoExpressMode}
      handleApplyExpressionColor={tonalActions.handleApplyExpressionColor}
      handleApplyLayerColor={tonalActions.handleApplyLayerColor}
      addLayerMask={handleGuardedAddLayerMask}
      removeLayerMask={handleGuardedRemoveLayerMask}
      toggleLayerMask={handleGuardedToggleLayerMask}
      toggleMaskLinked={handleGuardedToggleMaskLinked}
      handleOpenAdjustmentModal={tonalActions.handleOpenAdjustmentModal}
      handleOpenLayerStylesModal={tonalActions.handleOpenLayerStylesModal}
      onEditVectorLayer={shapeFillTools.openLayerForEditing}
      onRasterizeLayer={handleRasterizeLayer}
      onMergeFolder={handleMergeFolder}
      onSelectLayerPixels={selectionTools.handleSelectLayerPixels}
      onPlayAutoAction={handlePlayAutoAction}
      externalFileDropTarget={externalFileDrop.activeDropTarget}
      onSetLayers={layerMgr.setLayers}
    >
      <DocumentLifecycleManager
        layers={layerMgr.layers}
        layersSessionId={layerMgr.layersSessionId}
        activeLayerId={layerMgr.activeLayerId}
        resetToNewCanvas={layerMgr.resetToNewCanvas}
        onSelectDocument={docLifecycle.handleSelectDocument}
        onOpenFilePaths={docLifecycle.handleOpenFilePaths}
        onCreateNewCanvas={docLifecycle.handleCreateNewCanvas}
      />

      <GlobalShortcutListener
        hasOpenDocument={hasOpenDocument}
        dimensions={dimensions}
        layers={layerMgr.layers}
        activeLayer={layerMgr.activeLayer}
        activeLayerId={layerMgr.activeLayerId}
        selection={selectionTools.selection}
        transformSession={selectionTools.transformSession}
        textSession={shapeFillTools.textSession}
        activeAnimationTimeline={activeAnimationTimeline}
        isSpaceDown={nav.isSpaceDown}
        isHostModalOpen={collab.isHostModalOpen}
        isDrawingRef={drawing.isDrawingRef}
        isSelectionPenDrawingRef={selectionTools.isSelectionPenDrawingRef}
        isPipetteSamplingRef={shapeFillTools.isPipetteSamplingRef}
        handleUndo={handleUndo}
        redo={handleRedo}
        handleAddLayer={handleRecordedAddLayer}
        handleTriggerOpenFile={docLifecycle.handleTriggerOpenFile}
        handleSave={docLifecycle.handleSave}
        handleSaveIncremental={docLifecycle.handleSaveIncremental}
        handleSaveAs={docLifecycle.handleSaveAs}
        duplicateLayer={handleRecordedDuplicateLayer}
        handleMergeDown={handleMergeDown}
        handleMergeVisibleToNewLayer={handleMergeVisibleToNewLayer}
        handleSelectAdjacentLayer={handleSelectAdjacentLayer}
        handleMoveActiveLayer={handleMoveActiveLayer}
        handleToggleActiveLayerProperty={handleToggleActiveLayerProperty}
        handleSelectLayerPixels={selectionTools.handleSelectLayerPixels}
        handleQuickTransformLayer={selectionTools.handleQuickTransformLayer}
        handleFillSelectionColor={selectionTools.handleFillSelectionColor}
        handleCropToSelection={handleCropToSelection}
        rotateViewBy={nav.rotateBy}
        handleCutSelection={selectionTools.handleCutSelection}
        handleCopySelection={selectionTools.handleCopySelection}
        handleCopySelectedLayer={docLifecycle.handleCopySelectedLayer}
        handlePasteSelectedLayer={docLifecycle.handlePasteSelectedLayer}
        handleMoveSelectionToNewLayer={selectionTools.handleMoveSelectionToNewLayer}
        handleCopySelectionToNewLayer={selectionTools.handleCopySelectionToNewLayer}
        handleGroupSelectedLayers={collab.handleGroupSelectedLayers}
        handleStartTransform={selectionTools.handleStartTransform}
        setTransformSession={selectionTools.setTransformSession}
        handleSelectAll={selectionTools.handleSelectAll}
        handleDeselect={selectionTools.handleDeselect}
        handleInvertSelection={selectionTools.handleInvertSelection}
        handleApplyReverseGradient={tonalActions.handleApplyReverseGradient}
        handleOpenTonalModal={tonalActions.handleOpenTonalModal}
        handleUpdateAnimationTimeline={handleUpdateAnimationTimeline}
        handleAddAnimationCel={handleAddAnimationCel}
        zoomIn={nav.zoomIn}
        zoomOut={nav.zoomOut}
        resetZoomAndCenter={nav.resetZoomAndCenter}
        resetZoomTo100={nav.resetZoomTo100}
        resetRotation={nav.resetRotation}
        toggleFlipHorizontal={nav.toggleFlipHorizontal}
        toggleFlipVertical={nav.toggleFlipVertical}
        handleClearSelection={selectionTools.handleClearSelection}
        handleClearActiveLayer={collab.handleClearActiveLayer}
        handleDeleteSelectedLayer={docLifecycle.handleDeleteSelectedLayer}
        handleDeleteSelectedLayers={collab.handleDeleteSelectedLayers}
        handleCancelTransform={selectionTools.handleCancelTransform}
        handleCancelText={shapeFillTools.handleCancelText}
        handleApplyTransform={selectionTools.handleApplyTransform}
        handleProcessFile={docLifecycle.handleProcessFile}
        showToast={showToast}
      />

      <ModalHost
        layers={layerMgr.layers}
        activeLayer={layerMgr.activeLayer}
        getEffectiveOpacity={layerMgr.getEffectiveOpacity}
        isLayerEffectivelyVisible={layerMgr.isLayerEffectivelyVisible}
        handleCreateNewCanvas={docLifecycle.handleCreateNewCanvas}
        handlePreviewCanvasTexture={docLifecycle.handlePreviewCanvasTexture}
        handleApplyCanvasTexture={docLifecycle.handleApplyCanvasTexture}
        handleResizeCanvas={docLifecycle.handleResizeCanvas}
        selectionBounds={selectionTools.selection?.bounds ?? null}
        handleUpdateSettings={docLifecycle.handleUpdateSettings}
        handleRestoreCrashedSession={docLifecycle.handleRestoreCrashedSession}
        handleDiscardCrashedSession={docLifecycle.handleDiscardCrashedSession}
        handleDiscardAllCrashedSessions={docLifecycle.handleDiscardAllCrashedSessions}
        handleTonalCancel={tonalActions.handleTonalCancel}
        handleTonalApply={tonalActions.handleTonalApply}
        handleTonalPreviewChange={tonalActions.handleTonalPreviewChange}
        handleApplyFilter={handleRecordedApplyFilter}
        handleFilterPreviewChange={tonalActions.handleFilterPreviewChange}
        handleFilterClose={tonalActions.handleFilterClose}
        handleApplyAdjustment={tonalActions.handleApplyAdjustment}
        handleApplyLayerStyles={tonalActions.handleApplyLayerStyles}
        handlePreviewLayerStyles={tonalActions.handlePreviewLayerStyles}
        handleConfirmTone={tonalActions.handleConfirmTone}
        isHostModalOpen={collab.isHostModalOpen}
        setIsHostModalOpen={collab.setIsHostModalOpen}
        isCollabHost={collab.isHost}
        isCollabConnected={collab.isConnected}
        collabConnectionStatus={collab.connectionStatus}
        collabReconnectAttempt={collab.reconnectAttempt}
        collabMyRole={collab.myRole}
        collabHostInfo={collab.hostInfo}
        collabPeers={collab.peers}
        collabBannedPeerIds={collab.bannedPeerIds}
        collabMyPeer={collab.myPeer}
        updateMyName={collab.updateMyName}
        handleStartHosting={collab.handleStartHosting}
        handleStartWebRtcHosting={collab.handleStartWebRtcHosting}
        stopHosting={collab.stopHosting}
        joinByInviteUrl={collab.joinByInviteUrl}
        leaveRoom={collab.leaveRoom}
        onSetPeerRole={collab.setPeerRole}
        onKickPeer={collab.kickPeer}
        onBanPeer={collab.banPeer}
        onUnbanPeer={collab.unbanPeer}
        followingPeerId={collab.followingPeerId}
        onToggleFollowPeer={collab.toggleFollowPeer}
        grabbingPeerId={collab.grabbingPeerId}
        onGrabPeerBrush={collab.grabPeerBrush}
        clipboardInvite={collab.clipboardInvite}
        setClipboardInvite={collab.setClipboardInvite}
        webLandingInvite={collab.webLandingInvite}
        setWebLandingInvite={collab.setWebLandingInvite}
        joinRoom={collab.joinRoom}
        onCaptureTimelapseNow={handleCaptureTimelapseNow}
        handleSave={docLifecycle.handleSave}
        handleSaveDocumentById={docLifecycle.handleSaveDocumentById}
        handleForceCloseDocument={docLifecycle.handleForceCloseDocument}
        showToast={showToast}
      />
    </AppShell>
  );
}

export default App;
