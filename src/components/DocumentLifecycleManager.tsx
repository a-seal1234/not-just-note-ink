import React, { useRef, useEffect, useCallback } from 'react';
import {
  AnimationTimeline,
  CanvasColorMode,
  CanvasDimensions,
  CanvasSelection,
  CanvasTextureSettings,
  DocumentStateDelta,
  DocumentTab,
  LayerItem,
  LoadedDocument,
  NewCanvasOptions,
  NotebookDocumentMeta,
  PdfLinkedMeta,
  sanitizeCanvasTextureSettings,
} from '../types/editor';
import {
  buildNotebookMetaFromOptions,
  createPdfLinkedLayer,
} from '../utils/notebookModel';
// TASK-214 — notebook round-trip: doc-meta metadata carrier + `.noteink`
// ZIP content detection (web save/reopen paths).
import {
  buildNotebookDocMeta,
  extractNotebookFromDocMeta,
} from '../utils/webStorage/notebookMeta';
import { detectNoteinkFile } from '../utils/noteinkFileFormat';
// TASK-214 — Page-1 thumbnail capture (OPFS `thumbnail.png` for Recent Projects).
import { captureSaveThumbnail, ensurePageOneThumbnail } from '../utils/webThumbnail';
// Type-only import: pdfIngest (and its static pdf-lib dependency) must stay
// OUT of the main bundle (Invariant 1) — the runtime module is loaded via a
// dynamic import at the single PDF-ingest call site below.
import type { PdfIngestSourceMeta } from '../services/pdfIngest';
import { getPdfRendererClient } from '../services/pdf';
import { AppSettings, ResizeCanvasOptions } from '../types/settings';
import { openFile } from '../utils/imageLoader';
import {
  buildNextIncrementalStem,
  getParentDirectory,
  promptExportPngImage,
  promptSaveAs,
  sanitizeDocumentStem,
  SaveDocumentData,
  SaveProgress,
  saveToExistingHandle,
} from '../utils/saveManager';
import { globalTimelapseManager } from '../utils/timelapseEngine';
import {
  FileSystemFileHandleLike,
  RecentDocument,
  saveRecentDocument,
} from '../utils/recentDocumentsManager';
import { enforceColorMode } from '../utils/colorUtils';
import {
  describeBrushPackImport,
  importBrushFile,
  importBrushPack,
  isBrushPackFileName,
  isSupportedBrushFileName,
} from '../utils/inkbBrushFormat';
import { documentStore } from '../utils/documentStore';
import {
  getDeleteLockReason,
} from '../hooks/layerManager/layerTreeOps';
import {
  computeRecommendedSettings,
  NativeAdapterHint,
  performanceManager,
  SystemHardwareInfo,
} from '../utils/performanceManager';
import {
  artworkTimeTracker,
  sanitizeWorkTimeMs,
} from '../utils/artworkTimeTracker';
import { shortcutManager } from '../utils/shortcutManager';
import { recoveryService, CrashedSessionInfo } from '../services/recoveryService';
// TASK-210 — web OPFS persistence: storage facade + engine `.ink` serialize binding
// + web-engine detection, so the live web app can create/open/save/rename/close
// documents through webDocumentStorage instead of the native disk/dialog paths.
import { webDocumentStorage, WebStorageLockConflictError } from '../utils/webStorage/webDocumentStorage';
import { WAL_ENTRY_LAYER_MUTATION, WAL_ENTRY_VECTOR_STROKE } from '../utils/webStorage/walFormat';
import { webSerializeInk } from '../utils/wasmEngineClient';
import { isEngineBackendActive, isWebEngineMode, waitForWebEngineReady } from '../utils/engineTransport';
import { isProjectPath, projectManager } from '../services/projectManager';
import { multiplayerService } from '../services/multiplayerService';
import {
  colorSetsStoreActions,
  documentStoreActions,
  getDocumentEditCount,
  toolStoreActions,
  uiStoreActions,
  useDocumentStore,
  useToolStore,
  useUiStore,
} from '../stores';
import { findPageIndexOfDocument, useProjectStore } from '../stores/useProjectStore';
import { PushHistoryStepFn } from '../hooks/drawing';
import {
  CanvasResizeGeometry,
  CanvasResizeResult,
  transformPerspectiveRulerForResize,
  transformStraightRulerForResize,
} from '../hooks/layerManager/useLayerResize';
import { cloneSelectionForHistory } from '../utils/selectionUtils';
import { isTauriEnvironment } from '../hooks/useMultiplayer';
import {
  SaveDocumentResult,
  isFinalizingAppClose,
  requestAppClose,
  requestDocumentClosePrompt,
} from '../utils/appCloseFlow';
import { installReloadGuard } from '../utils/reloadGuard';
import { reportSplashProgress } from '../utils/splashBridge';
import {
  createZeroCopyPathDescriptorFile,
  findOpenDocumentBySourcePath,
  isNativeZeroCopyOpenFormat,
  isTauriDesktop,
  listenForOpenFiles,
  normalizePathForComparison,
  readTauriPathAsFile,
  takePendingOpenFiles,
} from '../utils/osFileOpen';
import { extractFilenameFromPath, getExtensionLower } from '../utils/fileDropImport';
import { transformCameraForResize } from '../utils/animationCamera';
import { transformMotionsForResize } from '../utils/layerMotion';
import {
  isDisabledAnimationTimelineMarker,
  parkLoadedAnimationTimeline,
  recoverAnimationTimelineFromCelLayers,
  sanitizeLoadedAnimationTimeline,
} from '../utils/animationEngine';
import { getRememberedSaveDir, rememberSaveDir } from '../utils/fileSaveDialog';
import {
  addNativeLayer,
  clearNativeNeighborPageSlots,
  clearNativeWorldLayout,
  closeNativeDocument,
  flushNativeGpuPool,
  fromNativeLayerNodeMeta,
  getNativeDocumentState,
  getNativeMemoryStats,
  initNativeEngineBridge,
  isNativeCanvasActive,
  NativeMemoryStats,
  nativeRecoveryRestore,
  openNativeDocumentBytes,
  openNativeDocumentFromPath,
  prepareNativeIncrementalSavePath,
  purgeNativeMemory,
  resizeNativeCanvas,
  saveNativeClipDocument,
  saveNativeInkDocument,
  saveNativeInkDocumentIncremental,
  saveNativeInkDocumentWithDialog,
  setNativeActiveLayer,
  setNativeCanvasTexture,
  setNativeMemoryBudget,
  subscribeNativeCanvasActive,
  subscribeNativeEngineReady,
  subscribeNativeStrokeCommitted,
  switchNativeDocument,
  syncNativeDocumentMeta,
  vramBudgetMbFromPreset,
} from '../utils/nativeEngineBridge';
import { t } from '../i18n';
import { localizeCspImportWarning } from '../utils/cspImportWarnings';
import { guardCollabEdit } from '../utils/collabEditGuard';

// TASK-210 — replay uncheckpointed WAL frames (already inflated by
// recoveryService.loadSessionData) on top of the committed manifest layers.
// Vector-stroke entries append strokes to their layer; layer-mutation entries
// replace the layer structure. Pure + synchronous (payloads arrive inflated).
function replayWebWalEntries(
  baseLayers: Array<Record<string, unknown>>,
  walEntries: Array<{ entry_type: number; payload: number[] | Uint8Array }>
): { layers: Array<Record<string, unknown>>; activeLayerId: string } {
  let layers = baseLayers;
  let activeLayerId = '';
  const decoder = new TextDecoder();
  // BUG #12: track the latest full vector-stroke snapshot per layer so
  // WAL_ENTRY_LAYER_MUTATION (which strips vectorStrokes) never wipes them.
  const vecSnapshot = new Map<string, unknown[]>();
  for (const entry of walEntries) {
    let data: Record<string, unknown>;
    try {
      const bytes = Array.isArray(entry.payload)
        ? new Uint8Array(entry.payload)
        : entry.payload;
      data = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>;
    } catch {
      continue; // corrupted entry -> skip, keep replaying the rest
    }
    if (entry.entry_type === WAL_ENTRY_LAYER_MUTATION) {
      if (Array.isArray(data.layers)) {
        // Preserve vector strokes across the mutation: re-attach the latest
        // per-layer snapshot so a rename/visibility/add-layer never wipes ink.
        layers = (data.layers as Array<Record<string, unknown>>).map((l) => {
          const id = typeof l.id === 'string' ? l.id : '';
          const snap = vecSnapshot.get(id);
          return snap ? { ...l, vectorStrokes: snap } : l;
        });
      }
      if (typeof data.activeLayerId === 'string') activeLayerId = data.activeLayerId;
    } else if (entry.entry_type === WAL_ENTRY_VECTOR_STROKE) {
      const layerId = typeof data.layerId === 'string' ? data.layerId : '';
      const strokes = Array.isArray(data.strokes) ? data.strokes : [];
      // BUG #12: `strokes` is the FULL after-state of the layer (not a delta),
      // so REPLACE - appending caused O(N^2) duplication and never applied erases.
      vecSnapshot.set(layerId, strokes);
      const layer = layers.find((l) => l.id === layerId);
      if (layer) {
        layer.vectorStrokes = strokes;
      }
    }
  }
  return { layers, activeLayerId };
}

function hasMeaningfulLayerEdit(prev: LayerItem[], next: LayerItem[]): boolean {
  if (prev === next) return false;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.type !== b.type ||
      a.visible !== b.visible ||
      a.opacity !== b.opacity ||
      a.blendMode !== b.blendMode ||
      a.locked !== b.locked ||
      a.alphaLocked !== b.alphaLocked ||
      a.clipped !== b.clipped ||
      a.parentId !== b.parentId ||
      a.isReference !== b.isReference ||
      a.isToneLayer !== b.isToneLayer ||
      a.toneEnabled !== b.toneEnabled ||
      a.toneFrequency !== b.toneFrequency ||
      a.toneAngle !== b.toneAngle ||
      a.toneDotShape !== b.toneDotShape ||
      a.toneDensity !== b.toneDensity ||
      a.toneDensityType !== b.toneDensityType ||
      a.toneNoiseSize !== b.toneNoiseSize ||
      a.toneNoiseFactor !== b.toneNoiseFactor ||
      a.toneOffsetX !== b.toneOffsetX ||
      a.toneOffsetY !== b.toneOffsetY ||
      a.toneTextureId !== b.toneTextureId ||
      a.toneTextureScale !== b.toneTextureScale ||
      a.toneTextureMix !== b.toneTextureMix ||
      a.toneTextureInvert !== b.toneTextureInvert ||
      a.toneReflectOpacity !== b.toneReflectOpacity ||
      a.toneWhite !== b.toneWhite ||
      a.tonePosterize !== b.tonePosterize ||
      a.layerColorEnabled !== b.layerColorEnabled ||
      a.layerColor !== b.layerColor ||
      a.expressionColor !== b.expressionColor ||
      a.maskEnabled !== b.maskEnabled ||
      a.maskLinked !== b.maskLinked ||
      a.maskVersion !== b.maskVersion ||
      a.adjustmentData !== b.adjustmentData ||
      a.styles !== b.styles ||
      a.vectorStrokes !== b.vectorStrokes ||
      a.textData !== b.textData ||
      a.comicFrames !== b.comicFrames
    ) {
      return true;
    }
  }
  return false;
}

function computeEffectiveOpacityForLayers(allLayers: LayerItem[], layer: LayerItem): number {
  let opacity = layer.opacity;
  let parentId = layer.parentId;
  const visited = new Set<string>([layer.id]);
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = allLayers.find((l) => l.id === parentId);
    if (!parent) break;
    opacity *= parent.opacity;
    parentId = parent.parentId;
  }
  return opacity;
}

function computeLayerVisibleForLayers(allLayers: LayerItem[], layer: LayerItem): boolean {
  if (!layer.visible) return false;
  let parentId = layer.parentId;
  const visited = new Set<string>([layer.id]);
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = allLayers.find((l) => l.id === parentId);
    if (!parent) break;
    if (!parent.visible) return false;
    parentId = parent.parentId;
  }
  return true;
}

interface FileWithOptionalPath extends File {
  path?: string;
}

interface PickerWindow extends Window {
  showOpenFilePicker?: (options?: {
    types?: Array<{ description?: string; accept: Record<string, string[]> }>;
    multiple?: boolean;
  }) => Promise<FileSystemFileHandleLike[]>;
}

interface ProcessFileOptions {
  handle?: FileSystemFileHandleLike | null;
  sourcePath?: string;
  docId?: string;
  isStarred?: boolean;
  /** Optional file size hint (e.g. from RecentDocument) when opening zero-copy directly from disk. */
  fileSizeHint?: number;
  /** When true, rethrows errors to the caller instead of showing an alertDialog (used by Recent fallback). */
  rethrowOnError?: boolean;
  /**
   * TASK-214 — restored frontend notebook model for a multi-page `.noteink`
   * document (OPFS reopen via doc-meta, or `.noteink` ZIP content detection).
   * Attached to the committed `DocumentTab` so `NotebookPageNav` / page
   * switching / PdfLinked overlays work immediately after cold start.
   */
  notebook?: NotebookDocumentMeta | null;
}

interface NativePickOpenPathResponse {
  canceled: boolean;
  fileName?: string | null;
  path?: string | null;
  directory?: string | null;
  extension?: string | null;
}

interface OpenFileDialogOptions {
  initialDir?: string;
  recentFallback?: {
    id: string;
    title: string;
    path?: string;
    isStarred?: boolean;
  };
}

const OPEN_FILE_DIALOG_FILTERS = [
  {
    name: 'Ink Studio & Image Files',
    extensions: [
      'ink',
      'psd',
      'psb',
      'clip',
      'csp',
      'lip',
      'png',
      'jpg',
      'jpeg',
      'webp',
      'bmp',
      'gif',
      'svg',
      'inkb',
      'sut',
      'sutg',
      'cls',
      'sora',
      'inkproj',
      'cmc',
    ],
  },
  { name: 'Ink Studio Project', extensions: ['ink'] },
  { name: 'Comic Project', extensions: ['inkproj'] },
  { name: 'Photoshop Document', extensions: ['psd', 'psb'] },
  { name: 'Clip Studio Paint', extensions: ['clip', 'csp', 'lip', 'cmc'] },
  { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'svg'] },
  { name: 'Brushes & Color Sets', extensions: ['inkb', 'sut', 'sutg', 'cls'] },
];

function resolveRecentFallbackMatch(
  recentFallback: OpenFileDialogOptions['recentFallback'],
  pickedFileName: string,
  pickedPath?: string
): { docId?: string; isStarred?: boolean } {
  if (!recentFallback) return {};
  if (pickedPath && recentFallback.path) {
    const pickedNorm = normalizePathForComparison(pickedPath);
    const recentNorm = normalizePathForComparison(recentFallback.path);
    if (pickedNorm && recentNorm && pickedNorm === recentNorm) {
      return { docId: recentFallback.id, isStarred: recentFallback.isStarred };
    }
  }
  const pickedBase = pickedFileName.trim().toLowerCase();
  const recentBase = recentFallback.title.trim().toLowerCase();
  if (pickedBase && recentBase && pickedBase === recentBase) {
    return { docId: recentFallback.id, isStarred: recentFallback.isStarred };
  }
  return {};
}

const DIRECT_SAVE_EXTENSIONS = new Set([
  '.ink',
  '.clip',
  '.psd',
  '.psb',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
]);

/** Extension for new files. `.clip` files are only written into the file they were opened from. */
function newFileExtension(extension: string | undefined): string {
  return !extension || ['.sora', '.clip'].includes(extension.toLowerCase()) ? '.ink' : extension;
}

function isRealNativeDiskPath(p: string | null | undefined): p is string {
  if (!p || typeof p !== 'string') return false;
  const trimmed = p.trim();
  if (!trimmed) return false;
  // Ignore legacy placeholder display paths that were never real disk paths
  if (trimmed.startsWith('InkStudio\\') || trimmed.startsWith('InkStudio/')) return false;
  if (trimmed.startsWith('C:\\Users\\Artist\\Documents\\InkStudio\\')) return false;
  return /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('/');
}

const OPEN_FILE_PICKER_TYPES = [
  {
    description: 'Ink Studio & Image Files',
    accept: {
      'application/octet-stream': [
        '.ink',
        '.psd',
        '.psb',
        '.clip',
        '.csp',
        '.lip',
        '.inkb',
        '.sut',
        '.sutg',
        '.sora',
      ],
      'image/png': ['.png'],
      'image/jpeg': ['.jpg', '.jpeg'],
      'image/webp': ['.webp'],
      'image/bmp': ['.bmp'],
      'image/gif': ['.gif'],
      'image/svg+xml': ['.svg'],
    },
  },
];

export interface UseDocumentLifecycleParams {
  layers: LayerItem[];
  layersSessionId?: string | null;
  activeLayer: LayerItem | undefined;
  activeLayerId: string;
  getEffectiveOpacity: (layer: LayerItem) => number;
  isLayerEffectivelyVisible: (layer: LayerItem) => boolean;
  setActiveLayerId: (id: string) => void;
  /**
   * Layer-manager UI state setter. Document creation must keep the UI layer
   * state identical to the layers committed with the document (TASK-214
   * smoke-test fix): the overlay/text-select chrome and hybrid export read
   * the LIVE UI layers, so a seeded PdfLinked layer that only lands in the
   * store document would be invisible until a session reload.
   */
  setLayers: (layers: LayerItem[]) => void;
  resetToNewCanvas: (
    dims: CanvasDimensions,
    bgColor: string,
    mode: CanvasColorMode,
    defaultFreq: number,
    docId: string,
    canvasTexture?: CanvasTextureSettings | null,
    workingLayerType?: 'raster' | 'vector'
  ) => { layers: LayerItem[]; activeLayerId: string };
  setDefaultToneFrequency: (freq: number) => void;
  clearDocument: () => void;
  loadDocument: (
    doc: Pick<LoadedDocument, 'name' | 'dimensions' | 'colorMode' | 'layers'>,
    sessionId?: string,
    alreadyInGrid?: boolean
  ) => void;
  switchDocumentSession: (
    docId: string,
    layers: LayerItem[],
    activeLayerId: string,
    dimensions: CanvasDimensions
  ) => void;
  resizeCanvas: (
    newDims: CanvasDimensions,
    options: ResizeCanvasOptions
  ) => CanvasResizeResult | void;
  /** Moves text, strokes and frames for a resize in the engine and returns the changed layers */
  moveLayerContents: (geometry: CanvasResizeGeometry) => LayerItem[];
  copyLayer: (id: string) => LayerItem | null;
  pasteLayer: () => Promise<{
    success: boolean;
    layerId?: string;
    layerName?: string;
    isExternalImage?: boolean;
    tileDeltas?: import('../types/editor').TileDelta[];
    layerTreeDelta?: import('../types/editor').LayerTreeDelta;
  }>;
  onDeselectAfterPaste?: () => void;
  getSelection?: () => CanvasSelection | null;
  clearSelectionWithoutHistory?: () => void;
  /** Runs a change of the document behind the undo and redo steps before it */
  runAfterHistory: (task: () => void) => void;
  deleteLayer: (id: string) => void;
  pasteLayerFromFile: (file: File) => Promise<string>;
  importImageFileAsLayer?: (file: File) => Promise<{ id: string; name: string }>;
  onStartTransformImportedLayer?: (layerId: string) => void;
  resetZoomAndCenter: (dims?: CanvasDimensions, options?: { silent?: boolean }) => void;
  resetHistory: (targetDocumentId?: string) => void;
  pushHistoryStep: PushHistoryStepFn;
  /** Sets the timeline as part of another history step */
  applyAnimationTimeline?: (timeline: AnimationTimeline) => void;
  showToast: (msg: string) => void;
}

export function useDocumentLifecycle({
  layers,
  layersSessionId,
  activeLayer,
  activeLayerId,
  getEffectiveOpacity: _getEffectiveOpacity,
  isLayerEffectivelyVisible: _isLayerEffectivelyVisible,
  setActiveLayerId,
  setLayers,
  resetToNewCanvas,
  setDefaultToneFrequency,
  clearDocument,
  loadDocument,
  switchDocumentSession,
  resizeCanvas,
  moveLayerContents,
  copyLayer,
  pasteLayer,
  onDeselectAfterPaste,
  getSelection,
  clearSelectionWithoutHistory,
  runAfterHistory,
  deleteLayer,
  pasteLayerFromFile,
  importImageFileAsLayer,
  onStartTransformImportedLayer,
  resetZoomAndCenter,
  resetHistory,
  pushHistoryStep,
  applyAnimationTimeline,
  showToast,
}: UseDocumentLifecycleParams) {
  const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
  const documentName = useDocumentStore((s) => s.documentName);
  const savedFileInfo = useDocumentStore((s) => s.savedFileInfo);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const pasteFileInputRef = useRef<HTMLInputElement>(null);
  const import3DFileInputRef = useRef<HTMLInputElement>(null);
  const needsAdaptiveFitRef = useRef<boolean>(true);
  const pendingFitDimsRef = useRef<CanvasDimensions | null>(null);
  const openFileQueueRef = useRef<Promise<void>>(Promise.resolve());
  const savingDocIdsRef = useRef<Set<string>>(new Set());
  /** Per document: the rulers its user agreed to leave out of the `.clip` file. */
  const clipRulerNoticeRef = useRef<Map<string, string>>(new Map());
  const layersRef = useRef<LayerItem[]>(layers);
  layersRef.current = layers;
  const activeLayerIdRef = useRef<string>(activeLayerId);
  activeLayerIdRef.current = activeLayerId;
  const layersSessionIdRef = useRef<string | null | undefined>(layersSessionId);
  layersSessionIdRef.current = layersSessionId;

  const handleViewportReady = useCallback(
    (viewport: HTMLDivElement) => {
      if (needsAdaptiveFitRef.current) {
        if (viewport.clientWidth <= 0 || viewport.clientHeight <= 0) {
          return;
        }
        needsAdaptiveFitRef.current = false;
        const targetDims = pendingFitDimsRef.current || useDocumentStore.getState().dimensions;
        pendingFitDimsRef.current = null;
        resetZoomAndCenter(targetDims);
      }
    },
    [resetZoomAndCenter]
  );

  const handleCreateNewCanvas = useCallback(
    async (options: NewCanvasOptions) => {
      if (useUiStore.getState().isResizeCanvasModalOpen) {
        uiStoreActions.setResizeCanvasModalOpen(false);
      }
      if (useUiStore.getState().isCanvasTextureModalOpen) {
        uiStoreActions.setCanvasTextureModalOpen(false);
      }
      const safeWidth =
        typeof options?.width === 'number' && Number.isFinite(options.width) && options.width >= 1
          ? Math.round(options.width)
          : 1920;
      const safeHeight =
        typeof options?.height === 'number' && Number.isFinite(options.height) && options.height >= 1
          ? Math.round(options.height)
          : 1080;
      const safeDpi =
        typeof options?.dpi === 'number' && Number.isFinite(options.dpi) && options.dpi >= 1
          ? Math.round(options.dpi)
          : 300;
      const safeColorMode: CanvasColorMode =
        options?.colorMode === 'monochrome' || options?.colorMode === 'grayscale'
          ? options.colorMode
          : 'color';
      const safeBackgroundColor =
        typeof options?.backgroundColor === 'string' && options.backgroundColor.trim().length > 0
          ? options.backgroundColor
          : '#ffffff';
      const safeCanvasTexture = sanitizeCanvasTextureSettings(options?.canvasTexture);
      // TASK-214 follow-up: `let` — notebook mode may replace these with
      // page 1's own per-page dimensions after ingest.
      let newDims: CanvasDimensions = {
        width: safeWidth,
        height: safeHeight,
        dpi: safeDpi,
      };
      const rawName = (typeof options?.name === 'string' && options.name.trim() ? options.name : 'Untitled').trim();
      const name = rawName.replace(/\*+$/, '').trim() || 'Untitled';

      const rawPrimaryColor = useToolStore.getState().primaryColor;
      const primaryColor =
        typeof rawPrimaryColor === 'string' && rawPrimaryColor.trim().length > 0
          ? rawPrimaryColor
          : '#000000';
      if (safeColorMode === 'monochrome') {
        const snapPrimary = enforceColorMode(primaryColor, 'monochrome');
        toolStoreActions.setPrimaryColor(snapPrimary, false, 'monochrome');
        toolStoreActions.updateBrushSettings({ color: snapPrimary, hardness: 1.0 });
      } else if (safeColorMode === 'grayscale') {
        const snapPrimary = enforceColorMode(primaryColor, 'grayscale');
        toolStoreActions.setPrimaryColor(snapPrimary, false, 'grayscale');
        toolStoreActions.updateBrushSettings({ color: snapPrimary });
      }

      const defaultFreq =
        typeof options?.defaultFrequency === 'number' && Number.isFinite(options.defaultFrequency)
          ? options.defaultFrequency
          : 60;
      const prevActiveId = useDocumentStore.getState().activeDocumentId;
      const canSnapshotPrev =
        Boolean(prevActiveId) &&
        layersSessionIdRef.current === prevActiveId &&
        layersRef.current.length > 0;
      const prevSnapshotLayers = canSnapshotPrev ? layersRef.current : null;
      const prevSnapshotActiveLayerId = canSnapshotPrev ? activeLayerIdRef.current : '';

      const newDocId = `doc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      // TASK-214 — "Start from PDF" wiring: the ONLY async step in document
      // creation. Blank canvas / blank notebook paths never await anything
      // (Invariant 1: 1-click New Blank Note stays synchronous and fast).
      // The picked File is streamed into `sources/pdf/<sourceId>.pdf` via the
      // chunked ingest; on failure NO document is created (no half-broken
      // state) and the toast carries the reason. TASK-214 follow-up: ingest
      // + notebook meta now run BEFORE any UI mutation so page 1's own
      // dimensions can drive the engine canvas size.
      let pdfIngestResult: PdfIngestSourceMeta | null = null;
      if (options?.mode === 'notebook' && options?.pdfSource?.file) {
        const pdfFile = options.pdfSource.file;
        // PR 3: warm up pdfWorker + pdfium.wasm in parallel with OPFS ingest.
        // Strictly lazy — only runs after the user explicitly selects/drops a PDF.
        const pdfClient = getPdfRendererClient();
        void pdfClient.warmup().catch(() => {
          // Real init failures surface cleanly when page 1 renders.
        });
        // Prime in-memory bytes for page-1 render (avoid immediate OPFS read-back)
        // when the PDF is within a safe RAM cap (64 MiB).
        const PDF_INLINE_PRIME_MAX_BYTES = 64 * 1024 * 1024;
        const inlineBytesPromise =
          pdfFile.size > 0 &&
          pdfFile.size <= PDF_INLINE_PRIME_MAX_BYTES &&
          typeof pdfFile.arrayBuffer === 'function'
            ? pdfFile.arrayBuffer().then(
                (buf) => new Uint8Array(buf),
                () => null
              )
            : Promise.resolve(null);
        try {
          // Dynamic import keeps pdfIngest (+ its pdf-lib dependency) out of
          // the main bundle (Invariant 1); the chunk loads on first PDF import.
          const { ingestPdfFile } = await import('../services/pdfIngest');
          const [ingested, inlineBytes] = await Promise.all([
            ingestPdfFile({
              docId: newDocId,
              file: pdfFile,
              title: options.pdfSource.name,
            }),
            inlineBytesPromise,
          ]);
          pdfIngestResult = ingested;
          if (inlineBytes && inlineBytes.byteLength > 0) {
            // One-shot handoff: ensureSourceLoaded consumes & drops this ref immediately.
            pdfClient.primeSourceBytes(newDocId, ingested.id, inlineBytes);
          }
        } catch (err) {
          showToast(
            t('PDF ingest failed: {reason}', {
              reason: err instanceof Error ? err.message : String(err),
            })
          );
          return;
        }
      }

      // TASK-214 Slice 3 — notebook mode: attach the frontend `.noteink`
      // meta (pages/sources) to the document tab. The engine still operates
      // on one page at a time; notebook page 1 is the active canvas. The
      // legacy canvas path (options.mode absent/'canvas') is untouched —
      // Invariant 1: 1-click New Blank Note stays primary.
      let notebookMeta: NotebookDocumentMeta | null = null;
      let pdfLinkedSeed: PdfLinkedMeta | null = null;
      if (options?.mode === 'notebook') {
        const built = buildNotebookMetaFromOptions(options, {
          // Real ingest result is authoritative: the PdfLinked seed layer
          // references the stored sourceId, with sha256/pageCount recorded.
          sourceId: pdfIngestResult?.id,
          sha256: pdfIngestResult?.sha256,
          pageCount: pdfIngestResult?.pageCount,
          // TASK-214 follow-up — per-page MediaBox sizes (points) from ingest
          // seed EVERY page with its own dimensions (auto-seed 1..pageCount).
          pageDimensions: pdfIngestResult?.pageDimensions ?? null,
        });
        notebookMeta = built.meta;
        pdfLinkedSeed = built.pdfLinkedLayerSeed;
        // TASK-214 follow-up — the active canvas takes page 1's own
        // dimensions (A4 portrait PDF → 893×1263 canvas instead of the
        // user-chosen 1920×1080 landscape); pages without PDF dims keep the
        // user-chosen size, so blank notebooks are unchanged.
        const page1 = notebookMeta.pages[0]?.dimensions;
        if (page1 && Number.isFinite(page1.width) && Number.isFinite(page1.height)) {
          newDims = {
            width: Math.max(1, Math.round(page1.width)),
            height: Math.max(1, Math.round(page1.height)),
            dpi: typeof page1.dpi === 'number' && Number.isFinite(page1.dpi) ? page1.dpi : safeDpi,
          };
        }
        // TASK-214 — fire-and-forget Page-1 cover for the new PDF notebook:
        // render page 1 from PDFium into OPFS `thumbnail.png` so Recent
        // Projects shows a real cover before the first save/checkpoint.
        // Best effort (the PDF source is already in OPFS via ingest) — the
        // next save re-derives the thumbnail if this fails.
        void ensurePageOneThumbnail(newDocId, notebookMeta);
      }

      const { layers: initialLayers, activeLayerId: topId } = resetToNewCanvas(
        newDims,
        safeBackgroundColor,
        safeColorMode,
        defaultFreq,
        newDocId,
        safeCanvasTexture,
        // Notebook pages default to a Vector working layer; single-page
        // canvases stay raster (see resetToNewCanvas).
        options?.mode === 'notebook' ? 'vector' : 'raster'
      );

      let finalLayers: LayerItem[] = Array.isArray(initialLayers) ? initialLayers : [];
      if (options?.mode === 'notebook' && pdfLinkedSeed) {
        const pdfLayer = createPdfLinkedLayer(pdfLinkedSeed, {
          name: `${name} — PDF`,
        });
        // Stack the PDF page above the paper Background and below the
        // working layer (layers array is top-first; Background is last).
        const insertAt = Math.max(0, finalLayers.length - 1);
        finalLayers = [
          ...finalLayers.slice(0, insertAt),
          pdfLayer,
          ...finalLayers.slice(insertAt),
        ];
        // TASK-214 smoke-test fix: keep the layer-manager UI state identical
        // to the layers committed with the document. resetToNewCanvas seeded
        // the UI with the two raster layers only; the notebook block inserts
        // the PdfLinked seed above them. The overlay/text-select chrome and
        // hybrid export read the LIVE UI layers, so without this sync the
        // seed would never render (and exports would drop the PDF page) —
        // and the tab-switch snapshot would overwrite the store document
        // with the stale 2-layer UI state.
        if (finalLayers !== initialLayers) {
          setLayers(finalLayers);
          layersRef.current = finalLayers;
        }
        // TASK-214 follow-up (engine PDF layer): the new-canvas path only
        // creates the engine's two default raster layers — sync the PdfLinked
        // seed into the engine so the compositor can upload its render tiles
        // underneath the ink. addNativeLayer awaits any in-flight document
        // creation (resetToNewCanvas fires createNativeDocument async).
        // Restore `topId` afterwards because `native_engine_add_layer`
        // hardcodes `select_new = true` in both `ink-wasm` and `src-tauri`,
        // which would otherwise leave the locked PdfLinked layer active on
        // the engine side and silently drop strokes (`dabs: 0`).
        void addNativeLayer(newDocId, pdfLayer, insertAt, false)
          .then(() => setNativeActiveLayer(newDocId, topId))
          .catch(() => {
            // Transient bridge failure — JS layer state remains valid; the
            // overlay retries the upload on the next zoom-tier change.
          });
      }

      const newDoc: DocumentTab = {
        id: newDocId,
        name,
        dimensions: newDims,
        colorMode: safeColorMode,
        layers: finalLayers,
        activeLayerId: topId,
        perspectiveRuler: null,
        straightRuler: null,
        animation: null,
        defaultFrequency: defaultFreq,
        canvasTexture: safeCanvasTexture,
        workTimeMs: 0,
        notebook: notebookMeta,
      };

      artworkTimeTracker.initDocument(newDocId, 0);
      documentStoreActions.commitDocumentState({
        documents: (prev) => {
          const base = Array.isArray(prev) ? prev : [];
          const syncedPrev =
            prevSnapshotLayers && prevActiveId
              ? base.map((d) =>
                  d.id === prevActiveId
                    ? {
                        ...d,
                        layers: prevSnapshotLayers,
                        activeLayerId: prevSnapshotActiveLayerId || d.activeLayerId,
                      }
                    : d
                )
              : base;
          return [...syncedPrev, newDoc];
        },
        activeDocumentId: newDocId,
        dimensions: newDims,
        colorMode: safeColorMode,
        canvasTexture: safeCanvasTexture,
        documentName: name,
        activeLayerId: topId,
        savedFileInfo: null,
        perspectiveRuler: null,
        straightRuler: null,
        animationTimeline: null,
      });
      uiStoreActions.setAppView('workspace');
      needsAdaptiveFitRef.current = true;
      pendingFitDimsRef.current = newDims;
      resetZoomAndCenter(newDims);
      resetHistory(newDocId);
      showToast(t('Created {name}', { name }));
    },
    [resetHistory, resetToNewCanvas, resetZoomAndCenter, setLayers, showToast]
  );

  const handlePreviewCanvasTexture = useCallback((next: CanvasTextureSettings | null) => {
    const activeId = useDocumentStore.getState().activeDocumentId;
    if (!activeId) return;
    const sanitized = sanitizeCanvasTextureSettings(next);
    documentStoreActions.setCanvasTexture(sanitized, activeId);
    if (isNativeCanvasActive()) {
      void setNativeCanvasTexture(activeId, sanitized, false);
    }
  }, []);

  const handleApplyCanvasTexture = useCallback(
    (next: CanvasTextureSettings | null, initialTexture: CanvasTextureSettings | null) => {
      if (multiplayerService.isConnected() && multiplayerService.getLocalRole() === 'viewer') {
        showToast(t('Viewers have read-only access'));
        return;
      }
      const activeId = useDocumentStore.getState().activeDocumentId;
      if (!activeId) return;
      const sanitizedNext = sanitizeCanvasTextureSettings(next);
      const sanitizedBefore = sanitizeCanvasTextureSettings(initialTexture);
      const changed =
        (sanitizedNext?.textureId ?? null) !== (sanitizedBefore?.textureId ?? null) ||
        Math.abs((sanitizedNext?.strength ?? 0) - (sanitizedBefore?.strength ?? 0)) > 1e-4 ||
        Math.abs((sanitizedNext?.scale ?? 1) - (sanitizedBefore?.scale ?? 1)) > 1e-4;

      documentStoreActions.setCanvasTexture(sanitizedNext, activeId);
      if (isNativeCanvasActive()) {
        void setNativeCanvasTexture(activeId, sanitizedNext, changed, {
          hasBeforeOverride: true,
          beforeCanvasTexture: sanitizedBefore,
        });
      }
      if (changed) {
        documentStoreActions.markDocumentDirty(activeId, true);
        showToast(
          sanitizedNext
            ? t('Updated canvas texture')
            : t('Removed canvas texture')
        );
      }
    },
    [showToast]
  );

  const handleCopySelectedLayer = useCallback(() => {
    if (!activeLayer) return;
    const copied = copyLayer(activeLayerId);
    if (copied) {
      showToast(t('Copied layer "{name}"', { name: copied.name }));
    }
  }, [activeLayer, activeLayerId, copyLayer, showToast]);

  const handlePasteSelectedLayer = useCallback(async () => {
    // Collab: a paste creates a layer, which viewers may not do.
    if (!guardCollabEdit([])) return;
    const docId = useDocumentStore.getState().activeDocumentId;
    const res = await pasteLayer();
    if (res.success && res.layerName) {
      // The rest is about the document that is open now, not the one of the paste
      if (useDocumentStore.getState().activeDocumentId !== docId) return;
      if (res.layerId && ((res.tileDeltas && res.tileDeltas.length > 0) || res.layerTreeDelta)) {
        pushHistoryStep(
          'selection-move',
          t('Paste "{name}"', { name: res.layerName }),
          null,
          null,
          res.layerId,
          undefined,
          res.tileDeltas,
          undefined,
          undefined,
          undefined,
          false,
          res.layerTreeDelta
        );
      }
      onDeselectAfterPaste?.();
      if (res.isExternalImage && res.layerId) {
        onStartTransformImportedLayer?.(res.layerId);
      }
      showToast(t('Pasted into "{name}"', { name: res.layerName }));
    } else {
      showToast(t('Clipboard is empty'));
    }
  }, [onDeselectAfterPaste, onStartTransformImportedLayer, pasteLayer, pushHistoryStep, showToast]);

  const handleDeleteSelectedLayer = useCallback(() => {
    const lockReason = getDeleteLockReason(layers, [activeLayerId]);
    if (lockReason) {
      showToast(lockReason === 'group' ? t('Group is locked') : t('Layer is locked'));
      return;
    }
    const rasterCount = layers.filter((l) => l.type === 'raster').length;
    if (rasterCount <= 1) {
      showToast(t('Cannot delete the only raster layer'));
      return;
    }
    const layerName = activeLayer?.name || t('layer');
    deleteLayer(activeLayerId);
    showToast(t('Deleted layer "{name}"', { name: layerName }));
  }, [activeLayer, activeLayerId, deleteLayer, layers, showToast]);

  const handleTriggerPasteFromFile = useCallback(() => {
    pasteFileInputRef.current?.click();
  }, []);

  const handlePasteFileInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file && !guardCollabEdit([])) {
        if (pasteFileInputRef.current) pasteFileInputRef.current.value = '';
        return;
      }
      if (file) {
        try {
          let layerName: string;
          let createdLayerId: string | null = null;
          const docId = useDocumentStore.getState().activeDocumentId;
          if (importImageFileAsLayer) {
            const created = await importImageFileAsLayer(file);
            layerName = created.name;
            createdLayerId = created.id;
          } else {
            layerName = await pasteLayerFromFile(file);
          }
          if (useDocumentStore.getState().activeDocumentId !== docId) return;
          documentStoreActions.markDocumentDirty(useDocumentStore.getState().activeDocumentId, true);
          if (createdLayerId) {
            onStartTransformImportedLayer?.(createdLayerId);
          }
          showToast(t('Pasted "{name}" from file', { name: layerName }));
        } catch (err: unknown) {
          console.error('Failed to paste from file:', err);
          const errMsg = err instanceof Error ? err.message : String(err);
          void uiStoreActions.alertDialog({
            title: t('Paste Image Failed'),
            message: t('Failed to paste image from file: {error}', { error: errMsg }),
          });
        } finally {
          if (pasteFileInputRef.current) {
            pasteFileInputRef.current.value = '';
          }
        }
      }
    },
    [importImageFileAsLayer, onStartTransformImportedLayer, pasteLayerFromFile, showToast]
  );

  const handleTriggerImport3DFile = useCallback(() => {
    import3DFileInputRef.current?.click();
  }, []);

  const handleImport3DFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) {
        toolStoreActions.selectTool('3d');
        uiStoreActions.set3DLayerOpen(true, file);
        showToast(t('Importing 3D model "{name}" into 3D stage...', { name: file.name }));
        if (import3DFileInputRef.current) {
          import3DFileInputRef.current.value = '';
        }
      }
    },
    [showToast]
  );

  const resizeCanvasNow = useCallback(
    (options: ResizeCanvasOptions) => {
      const storeState = useDocumentStore.getState();
      const curDims = storeState.dimensions;
      const activeId = storeState.activeDocumentId;
      const newDims: CanvasDimensions = {
        width: options.width,
        height: options.height,
        dpi: options.dpi || curDims.dpi,
      };

      const beforeDims: CanvasDimensions = { ...curDims };
      const beforePersp = storeState.perspectiveRuler
        ? {
            ...storeState.perspectiveRuler,
            grid: { ...storeState.perspectiveRuler.grid },
            vps: storeState.perspectiveRuler.vps.map((vp) => ({ ...vp })),
          }
        : null;
      const beforeStraight = storeState.straightRuler
        ? { ...storeState.straightRuler }
        : null;
      const beforeSelection = cloneSelectionForHistory(getSelection?.() ?? null);

      const useNativeResize = isNativeCanvasActive() && Boolean(activeId);
      const resizeRes = useNativeResize
        ? undefined
        : (resizeCanvas(newDims, options) as CanvasResizeResult | void);

      const scaleContent = resizeRes ? resizeRes.scaleContent : Boolean(options.scaleContent);
      let offsetX = resizeRes ? resizeRes.offsetX : 0;
      let offsetY = resizeRes ? resizeRes.offsetY : 0;
      if (useNativeResize && !scaleContent) {
        const anchor = options.anchor || 'center';
        const dw = newDims.width - curDims.width;
        const dh = newDims.height - curDims.height;
        // Explicit crop offsets (free crop frame, "Fit to Selection", Crop to Selection) win over
        // the anchor, matching the CPU resize path; previously they were silently ignored here.
        if (typeof options.offsetX === 'number' && Number.isFinite(options.offsetX)) {
          offsetX = Math.round(options.offsetX);
        } else if (anchor.includes('left')) offsetX = 0;
        else if (anchor.includes('right')) offsetX = dw;
        else offsetX = Math.round(dw / 2);
        if (typeof options.offsetY === 'number' && Number.isFinite(options.offsetY)) {
          offsetY = Math.round(options.offsetY);
        } else if (anchor.includes('top')) offsetY = 0;
        else if (anchor.includes('bottom')) offsetY = dh;
        else offsetY = Math.round(dh / 2);
      }

      const scaleX = resizeRes ? resizeRes.scaleX : newDims.width / Math.max(1, curDims.width);
      const scaleY = resizeRes ? resizeRes.scaleY : newDims.height / Math.max(1, curDims.height);
      const afterPersp = transformPerspectiveRulerForResize(
        beforePersp,
        scaleContent,
        offsetX,
        offsetY,
        scaleX,
        scaleY
      );
      const afterStraight = transformStraightRulerForResize(
        beforeStraight,
        scaleContent,
        offsetX,
        offsetY,
        scaleX,
        scaleY
      );
      const beforeTimeline = storeState.animationTimeline;
      const { camera, motions } = beforeTimeline ?? {};
      const afterTimeline = beforeTimeline && (camera || motions) && {
        ...beforeTimeline,
        ...(camera && {
          camera: transformCameraForResize(
            camera,
            newDims,
            scaleContent,
            offsetX,
            offsetY,
            scaleX,
            scaleY
          ),
        }),
        ...(motions && {
          motions: transformMotionsForResize(
            motions,
            scaleContent,
            offsetX,
            offsetY,
            scaleX,
            scaleY
          ),
        }),
      };
      const documentStateDelta: DocumentStateDelta = {
        ...(beforePersp
          ? { beforePerspectiveRuler: beforePersp, afterPerspectiveRuler: afterPersp }
          : {}),
        ...(beforeStraight
          ? { beforeStraightRuler: beforeStraight, afterStraightRuler: afterStraight }
          : {}),
        ...(afterTimeline
          ? { beforeAnimationTimeline: beforeTimeline, afterAnimationTimeline: afterTimeline }
          : {}),
      };

      if (useNativeResize && activeId) {
        const resized = resizeNativeCanvas({
          docId: activeId,
          dimensions: newDims,
          offsetX,
          offsetY,
          scaleContent,
          bgHex: options.backgroundColor || '#ffffff',
          recordHistory: true,
          movedLayers: moveLayerContents({ scaleContent, offsetX, offsetY, scaleX, scaleY }),
          ...(Object.keys(documentStateDelta).length > 0 ? { documentStateDelta } : {}),
        }).catch((err) => console.warn('[DocumentLifecycle] Canvas resize failed:', err));
        recoveryService.notifyCanvasResized(activeId, resized);
      }

      if (clearSelectionWithoutHistory) {
        clearSelectionWithoutHistory();
      } else {
        onDeselectAfterPaste?.();
      }

      documentStoreActions.setDimensions(newDims, activeId);
      if (beforePersp) {
        documentStoreActions.setPerspectiveRuler(afterPersp, { recordHistory: false });
      }
      if (beforeStraight) {
        documentStoreActions.setStraightRuler(afterStraight, { recordHistory: false });
      }
      if (afterTimeline) applyAnimationTimeline?.(afterTimeline);
      documentStoreActions.markDocumentDirty(activeId, true);

      pendingFitDimsRef.current = newDims;
      needsAdaptiveFitRef.current = true;
      resetZoomAndCenter(newDims);

      if (!useNativeResize) {
        pushHistoryStep(
          'canvas-resize',
          scaleContent
            ? t('Resize Canvas ({width} × {height})', {
                width: newDims.width,
                height: newDims.height,
              })
            : t('Crop / Resize Canvas ({width} × {height})', {
                width: newDims.width,
                height: newDims.height,
              }),
          null,
          null,
          activeLayerId || layersRef.current[0]?.id || '',
          { x: 0, y: 0, width: newDims.width, height: newDims.height },
          resizeRes?.tileDeltas,
          undefined,
          undefined,
          undefined,
          false,
          resizeRes?.layerTreeDelta,
          {
            beforeDimensions: beforeDims,
            afterDimensions: { ...newDims },
            ...documentStateDelta,
            ...(beforeSelection ? { beforeSelection, afterSelection: null } : {}),
          }
        );
      }

      if (multiplayerService.isConnected()) {
        multiplayerService.sendCanvasResize(newDims, options);
      }
      showToast(
        t('Canvas resized to {width} × {height} px', {
          width: newDims.width,
          height: newDims.height,
        })
      );
    },
    [
      activeLayerId,
      applyAnimationTimeline,
      clearSelectionWithoutHistory,
      getSelection,
      moveLayerContents,
      onDeselectAfterPaste,
      pushHistoryStep,
      resetZoomAndCenter,
      resizeCanvas,
      showToast,
    ]
  );

  const handleResizeCanvas = useCallback(
    (options: ResizeCanvasOptions) => {
      if (multiplayerService.isConnected() && multiplayerService.getLocalRole() === 'viewer') {
        showToast(t('Viewers have read-only access'));
        return;
      }
      // Dimensions, content and rulers are read after the undo that may still change them
      const docId = useDocumentStore.getState().activeDocumentId;
      runAfterHistory(() => {
        if (useDocumentStore.getState().activeDocumentId === docId) resizeCanvasNow(options);
      });
    },
    [resizeCanvasNow, runAfterHistory, showToast]
  );

  const handleUpdateSettings = useCallback((newSettings: AppSettings) => {
    const prev = useUiStore.getState().appSettings;
    uiStoreActions.updateAppSettings(newSettings);
    shortcutManager.setOverrides(newSettings.shortcuts);
    if (prev.tileMemoryBudgetMb !== newSettings.tileMemoryBudgetMb) {
      documentStore.setTileBudgetMb(newSettings.tileMemoryBudgetMb || 1024);
    }
    if (prev.undoRamSteps !== newSettings.undoRamSteps) {
      documentStore.setSharedUndoRamStepsBudget(newSettings.undoRamSteps || 15);
    }
    if (prev.offloadInactiveTabs !== newSettings.offloadInactiveTabs) {
      documentStore.setOffloadInactiveUndoOnSwitch(newSettings.offloadInactiveTabs);
    }
    if (
      prev.renderBackend !== newSettings.renderBackend ||
      prev.gpuPowerPreference !== newSettings.gpuPowerPreference ||
      prev.desktopGraphicsApi !== newSettings.desktopGraphicsApi ||
      prev.webkitDmabufRenderer !== newSettings.webkitDmabufRenderer ||
      prev.scratchDiskPath !== newSettings.scratchDiskPath ||
      prev.scratchDiskCompression !== newSettings.scratchDiskCompression ||
      prev.cpuWorkerThreads !== newSettings.cpuWorkerThreads
    ) {
      void performanceManager.syncDesktopBackendConfig(newSettings);
    }
    if (
      prev.defaultStabilization !== newSettings.defaultStabilization ||
      prev.usePressureByDefault !== newSettings.usePressureByDefault ||
      prev.smoothingEnabled !== newSettings.smoothingEnabled
    ) {
      toolStoreActions.updateBrushSettings({
        stabilization: newSettings.defaultStabilization,
        usePressure: newSettings.usePressureByDefault,
        smoothing: newSettings.smoothingEnabled,
      });
    }
  }, []);

  const handleProcessFile = useCallback(
    async (file: File, options?: ProcessFileOptions) => {
      const lowerName = file.name.toLowerCase();
      if (
        (lowerName.endsWith('.glb') || lowerName.endsWith('.gltf') || lowerName.endsWith('.obj')) &&
        useDocumentStore.getState().documents.length > 0
      ) {
        toolStoreActions.selectTool('3d');
        uiStoreActions.set3DLayerOpen(true, file);
        showToast(t('Importing 3D model "{name}" into 3D stage...', { name: file.name }));
        return;
      }
      if (lowerName.endsWith('.cls')) {
        try {
          uiStoreActions.setLoading(true, t('Importing Color Set: {name}...', { name: file.name }));
          const res = await colorSetsStoreActions.importSetFile(file);
          if (res.ok) {
            showToast(
              t('Imported color set "{name}" ({count} colors)', {
                name: res.set.name,
                count: res.set.swatches.length,
              })
            );
          } else {
            showToast(res.error);
          }
        } catch {
          showToast(t('Failed to import color set file.'));
        } finally {
          uiStoreActions.setLoading(false, '');
          if (fileInputRef.current) {
            fileInputRef.current.value = '';
          }
        }
        return;
      }

      if (isSupportedBrushFileName(file.name)) {
        try {
          uiStoreActions.setLoading(true, t('Importing Brush: {name}...', { name: file.name }));
          if (isBrushPackFileName(file.name)) {
            showToast(describeBrushPackImport(await importBrushPack(file)));
            return;
          }
          const parsedBrush = await importBrushFile(file);
          if (parsedBrush.importWarnings && parsedBrush.importWarnings.length > 0) {
            const count = parsedBrush.importWarnings.length;
            showToast(
              count === 1
                ? t('Imported "{name}" (Notice: {notice})', {
                    name: parsedBrush.name,
                    notice: localizeCspImportWarning(parsedBrush.importWarnings[0]),
                  })
                : t('Imported "{name}" with {count} CSP import notices — check inspector', {
                    name: parsedBrush.name,
                    count,
                  })
            );
          } else {
            showToast(t('Imported brush "{name}"', { name: parsedBrush.name }));
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : t('Failed to import brush file.');
          showToast(msg);
        } finally {
          uiStoreActions.setLoading(false, '');
          if (fileInputRef.current) {
            fileInputRef.current.value = '';
          }
        }
        return;
      }

      // TASK-214 — PDFs are notebook sources, not engine-openable containers.
      // The generic opener below (openFile → open_ink_bytes) only understands
      // .ink/.psd/.clip/raster formats, and on the welcome screen the wasm
      // engine has never been spawned (no canvas mount yet), so routing a .pdf
      // through it failed with "wasm engine init not started" (desktop + tablet
      // report). Hand PDFs to the proven "Start from PDF" notebook flow
      // instead: it ingests via the pdfium worker (no engine needed before the
      // workspace mounts) and lands the user in a notebook whose page 1 is the
      // PDF.
      if (getExtensionLower(file.name) === '.pdf') {
        // sanitizeDocumentStem does not know .pdf (it is not a saveable
        // document extension), so strip it here before sanitizing.
        const stem = sanitizeDocumentStem(file.name.replace(/\.pdf$/i, ''), 'Untitled');
        await handleCreateNewCanvas({
          name: stem,
          width: 1920,
          height: 1080,
          dpi: 300,
          aspectRatioPreset: '',
          aspectRatioX: 1920,
          aspectRatioY: 1080,
          lockAspectRatio: false,
          backgroundColor: '#ffffff',
          colorMode: 'color',
          mode: 'notebook',
          pdfSource: { name: file.name, sizeBytes: file.size, file },
        });
        return;
      }

      // TASK-214 — `.noteink` round-trip: detect notebook bundles by CONTENT
      // (ZIP magic + `noteink-v1` manifest.json), not just the display-name
      // suffix. The OPFS reopen path passes `options.notebook` (the doc-meta
      // carrier) and skips detection entirely; file opens without a known
      // extension are probed so a suffix-less `.noteink` still routes here.
      // When the bundle carries an engine-openable active-page snapshot
      // (`pages/<pageId>.ink`), that snapshot becomes the open target and the
      // notebook model rides along on the committed tab.
      let noteinkNotebook: NotebookDocumentMeta | null = options?.notebook ?? null;
      let noteinkPdfSources: Record<string, Uint8Array> | null = null;
      let openTargetFile: File = file;
      if (!noteinkNotebook) {
        const detected = await detectNoteinkFile(file).catch(() => null);
        if (detected?.activePageInk) {
          noteinkNotebook = detected.notebook;
          noteinkPdfSources = detected.pdfSources;
          const noteinkStem = sanitizeDocumentStem(
            file.name.replace(/\.noteink$/i, ''),
            'Untitled'
          );
          openTargetFile = new File(
            [detected.activePageInk as unknown as BlobPart],
            `${noteinkStem}.ink`,
            { type: 'application/octet-stream' }
          );
        }
      }

      let nativeOpenedDocId: string | null = null;
      let committedNewDoc = false;
      let insertedPlaceholderDocId: string | null = null;
      let priorActiveIdBeforePlaceholder: string | null = null;
      let priorAppViewBeforePlaceholder: 'home' | 'workspace' = useUiStore.getState().appView;
      let priorSnapshotLayers: LayerItem[] | null = null;
      let priorSnapshotActiveLayerId = '';

      try {
        uiStoreActions.setLoading(true, t('Loading {name}...', { name: file.name }));

        const alreadyOpenId = options?.docId
          ? useDocumentStore.getState().documents.some((d) => d.id === options.docId)
          : false;
        const newDocId =
          options?.docId && !alreadyOpenId
            ? options.docId
            : `doc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        // TASK-214 — re-ingest bundled `.noteink` PDF sources into OPFS under
        // the new docId so PdfLinked overlays resolve them without re-importing
        // the PDF. (OPFS reopens already carry sources/pdf/* under the same id.)
        if (noteinkPdfSources) {
          for (const [sourceId, bytes] of Object.entries(noteinkPdfSources)) {
            await webDocumentStorage.writePdf(newDocId, bytes, sourceId).catch((err) => {
              console.warn('[noteink] Failed to store bundled PDF source:', err);
            });
          }
        }
        const fileHandle = options?.handle ?? undefined;
        const fileWithPath = file as FileWithOptionalPath;
        const candidateSourcePath = options?.sourcePath || fileWithPath.path || null;
        const realDiskPath = isRealNativeDiskPath(candidateSourcePath)
          ? candidateSourcePath
          : null;
        const openedExt =
          (realDiskPath ? getExtensionLower(realDiskPath) : '') || getExtensionLower(file.name);

        const isNativeZeroCopyFormat =
          isNativeZeroCopyOpenFormat(file.name) ||
          (realDiskPath !== null && isNativeZeroCopyOpenFormat(realDiskPath));

        // Capture any unsynced layer state belonging to the currently active tab before switching
        // (and before any cold-start placeholder tab replaces activeDocumentId).
        priorActiveIdBeforePlaceholder = useDocumentStore.getState().activeDocumentId;
        priorAppViewBeforePlaceholder = useUiStore.getState().appView;
        const canSnapshotPrior =
          Boolean(priorActiveIdBeforePlaceholder) &&
          layersSessionIdRef.current === priorActiveIdBeforePlaceholder &&
          layersRef.current.length > 0;
        priorSnapshotLayers = canSnapshotPrior ? layersRef.current : null;
        priorSnapshotActiveLayerId = canSnapshotPrior ? activeLayerIdRef.current : '';

        // Cold-start web guard: on WelcomeScreen (before CanvasArea has ever mounted),
        // `useWasmCanvasMount` has not yet called `startWebEngine(canvas)`, so calling
        // `open_ink_bytes` / `native_engine_open_file_bytes` throws
        // "wasm engine init not started". AppShell only mounts CanvasArea when
        // `hasOpenDocument && appView === 'workspace'`, so commit a lightweight
        // placeholder tab while `isLoadingFile` is true (blocking auto-hydration),
        // switch to 'workspace', await engine readiness, and flip cachedNativeActive.
        if (isWebEngineMode() && !isEngineBackendActive()) {
          const placeholderName =
            noteinkNotebook?.name?.trim() ||
            sanitizeDocumentStem(file.name, 'Untitled') ||
            'Untitled';
          const placeholderTab: DocumentTab = {
            id: newDocId,
            name: placeholderName,
            dimensions: { width: 800, height: 600, dpi: 72 },
            colorMode: 'color',
            layers: [],
            activeLayerId: '',
            perspectiveRuler: null,
            straightRuler: null,
            animation: null,
            workTimeMs: 0,
          };
          insertedPlaceholderDocId = newDocId;
          documentStoreActions.commitDocumentState({
            documents: (prev) => [...prev.filter((d) => d.id !== newDocId), placeholderTab],
            activeDocumentId: newDocId,
            documentName: placeholderName,
            activeLayerId: '',
          });
          uiStoreActions.setAppView('workspace');
          const ready = await waitForWebEngineReady(20_000);
          if (!ready) {
            throw new Error('Web engine did not become ready in time');
          }
          await initNativeEngineBridge();
        }

        let doc: LoadedDocument;
        let openedDirectlyInRust = false;
        let nativeFileSizeBytes: number | undefined;

        if (isNativeCanvasActive() && isNativeZeroCopyFormat) {
          // Phase 6 Zero-Copy Rust Hydration: parses .ink / .clip / .psd / WIC raster images directly into
          // crates/ink-engine SparseLayerGrid and returns ONLY compact metadata + 64x64 thumbnails!
          let nativeRes: Awaited<ReturnType<typeof openNativeDocumentFromPath>>;
          if (realDiskPath) {
            try {
              nativeRes = await openNativeDocumentFromPath(newDocId, realDiskPath);
            } catch (pathErr) {
              if (file.size > 0) {
                console.warn(
                  '[NativeEngine] Direct path open failed, falling back to bytes:',
                  pathErr
                );
                nativeRes = await openNativeDocumentBytes(
                  newDocId,
                  file.name,
                  new Uint8Array(await file.arrayBuffer())
                );
              } else {
                throw pathErr;
              }
            }
          } else {
            nativeRes = await openNativeDocumentBytes(
              newDocId,
              file.name,
              new Uint8Array(await file.arrayBuffer())
            );
          }
          openedDirectlyInRust = true;
          nativeOpenedDocId = newDocId;
          nativeFileSizeBytes = nativeRes.fileSizeBytes;
          doc = {
            name: nativeRes.doc.name || file.name,
            dimensions: nativeRes.doc.dimensions,
            colorMode: nativeRes.doc.colorMode,
            layers: nativeRes.doc.layers.map(fromNativeLayerNodeMeta),
            previewDataUrl: nativeRes.previewDataUrl ?? nativeRes.doc.previewDataUrl ?? undefined,
            perspectiveRuler: (nativeRes.doc.perspectiveRuler as any) ?? null,
            animationTimeline: nativeRes.doc.animationTimeline as any,
            timelapse: (nativeRes.doc.timelapse as any) ?? null,
            canvasTexture: sanitizeCanvasTextureSettings(nativeRes.doc.canvasTexture),
            workTimeMs: nativeRes.doc.workTimeMs,
            skippedCorrectionLayers: nativeRes.skippedCorrectionLayers,
          };
        } else {
          doc = await openFile(openTargetFile, newDocId);
          openedDirectlyInRust = isNativeCanvasActive();
          if (openedDirectlyInRust) {
            nativeOpenedDocId = newDocId;
          }
        }

        const initialSavedInfo =
          (realDiskPath || (fileHandle && openedExt !== '.clip')) &&
          DIRECT_SAVE_EXTENSIONS.has(openedExt)
            ? {
                name: file.name,
                ...(fileHandle ? { handle: fileHandle } : {}),
                ...(realDiskPath ? { path: realDiskPath } : {}),
                extension: openedExt,
              }
            : null;
        const resolvedSourcePath = realDiskPath;
        const safeCanvasTexture = sanitizeCanvasTextureSettings(doc.canvasTexture);
        let resolvedAnimationTimeline = sanitizeLoadedAnimationTimeline(doc.animationTimeline);
        parkLoadedAnimationTimeline(newDocId, doc.animationTimeline);
        // Rebuild a lost timeline from cel layers, unless the file says it was turned off.
        const recoveredOrphanedTimeline =
          !resolvedAnimationTimeline &&
          !isDisabledAnimationTimelineMarker(doc.animationTimeline) &&
          openedExt === '.ink' &&
          doc.layers.filter((l) => (l.id || '').startsWith('layer-cel-')).length >= 2;
        if (recoveredOrphanedTimeline) {
          resolvedAnimationTimeline = recoverAnimationTimelineFromCelLayers(doc.layers);
        }
        const activeFrameCelId = resolvedAnimationTimeline
          ? resolvedAnimationTimeline.cels[resolvedAnimationTimeline.currentFrame]
          : undefined;
        const activeFrameCelLayer = activeFrameCelId
          ? doc.layers.find((l) => l.id === activeFrameCelId && l.type === 'raster')
          : undefined;
        const topEditableLayer = doc.layers.find((l) => l.type === 'raster');
        const resolvedActiveLayerId =
          activeFrameCelLayer?.id || topEditableLayer?.id || doc.layers[0]?.id || '';
        const restoredWorkTimeMs = sanitizeWorkTimeMs(doc.workTimeMs);

        // Reconnect external persistent time-lapse recording (or migrate legacy embedded `.ink` frames)
        // BEFORE mutating React layers or document store state so no render/effect ever runs with
        // the new file's layers attached to the previously active tab!
        let restoredTimelapse = { enabled: false, frameCount: 0 };
        const frameTotal = doc.timelapseFrames?.length ?? 0;
        if (frameTotal > 0) {
          uiStoreActions.setLoading(
            true,
            frameTotal === 1
              ? t('Migrating time-lapse to local storage ({count} frame)...', { count: frameTotal })
              : t('Migrating time-lapse to local storage ({count} frames)...', {
                  count: frameTotal,
                })
          );
        }
        restoredTimelapse = await globalTimelapseManager.attachOrRestoreSession(newDocId, {
          documentName: doc.name,
          metadata: doc.timelapse ?? null,
          legacyFrames: doc.timelapseFrames,
          linkedDocId: options?.docId ?? null,
          sourcePath: resolvedSourcePath,
          fallbackDims: doc.dimensions,
          onProgress: (done, total) => {
            if (frameTotal > 0 && total > 0) {
              uiStoreActions.setLoading(
                true,
                t('Migrating time-lapse to local storage ({done}/{total})...', { done, total })
              );
            }
          },
        });

        // Capture any unsynced layer state belonging to the currently active tab before switching.
        const prevActiveId = insertedPlaceholderDocId
          ? priorActiveIdBeforePlaceholder
          : useDocumentStore.getState().activeDocumentId;
        const prevSnapshotLayers = insertedPlaceholderDocId
          ? priorSnapshotLayers
          : (() => {
              const canSnapshotPrev =
                Boolean(prevActiveId) &&
                layersSessionIdRef.current === prevActiveId &&
                layersRef.current.length > 0;
              return canSnapshotPrev ? layersRef.current : null;
            })();
        const prevSnapshotActiveLayerId = insertedPlaceholderDocId
          ? priorSnapshotActiveLayerId
          : prevSnapshotLayers
            ? activeLayerIdRef.current
            : '';

        // TASK-214 — the restored notebook model (OPFS doc-meta carrier or
        // `.noteink` ZIP detection) rides the committed tab: NotebookPageNav,
        // page switching and PdfLinked overlays all read `doc.notebook`.
        const resolvedDocName = noteinkNotebook?.name?.trim() || doc.name;
        const newDoc: DocumentTab = {
          id: newDocId,
          name: resolvedDocName,
          dimensions: doc.dimensions,
          colorMode: doc.colorMode,
          layers: doc.layers,
          activeLayerId: resolvedActiveLayerId || 'layer-1',
          perspectiveRuler: doc.perspectiveRuler ?? null,
          straightRuler: null,
          animation: resolvedAnimationTimeline,
          canvasTexture: safeCanvasTexture,
          sourcePath: resolvedSourcePath ?? undefined,
          savedFileInfo: initialSavedInfo ?? undefined,
          workTimeMs: restoredWorkTimeMs,
          notebook: noteinkNotebook ?? undefined,
        };

        artworkTimeTracker.initDocument(newDocId, restoredWorkTimeMs);
        loadDocument(doc, newDocId, openedDirectlyInRust);
        if (activeFrameCelLayer) {
          setActiveLayerId(activeFrameCelLayer.id);
        }
        if (recoveredOrphanedTimeline && resolvedAnimationTimeline && isNativeCanvasActive()) {
          void syncNativeDocumentMeta(newDocId, {
            animationTimeline: resolvedAnimationTimeline,
          }).catch(() => {});
        }

        documentStoreActions.commitDocumentState({
          documents: (prev) => {
            const syncedPrev =
              prevSnapshotLayers && prevActiveId
                ? prev.map((d) =>
                    d.id === prevActiveId
                      ? {
                          ...d,
                          layers: prevSnapshotLayers,
                          activeLayerId: prevSnapshotActiveLayerId || d.activeLayerId,
                        }
                      : d
                  )
                : prev;
            return [...syncedPrev.filter((d) => d.id !== newDocId), newDoc];
          },
          activeDocumentId: newDocId,
          dimensions: doc.dimensions,
          colorMode: doc.colorMode,
          canvasTexture: safeCanvasTexture,
          documentName: resolvedDocName,
          activeLayerId: resolvedActiveLayerId,
          savedFileInfo: initialSavedInfo,
          perspectiveRuler: doc.perspectiveRuler ?? null,
          straightRuler: null,
          animationTimeline: resolvedAnimationTimeline,
        });
        committedNewDoc = true;
        uiStoreActions.setAppView('workspace');

        needsAdaptiveFitRef.current = true;
        pendingFitDimsRef.current = doc.dimensions;
        resetZoomAndCenter(doc.dimensions);
        resetHistory(newDocId);

        saveRecentDocument({
          id: newDocId,
          title: noteinkNotebook ? resolvedDocName : file.name,
          path:
            resolvedSourcePath ||
            `C:\\Users\\Artist\\Documents\\InkStudio\\${file.name}`,
          size: file.size || nativeFileSizeBytes || options?.fileSizeHint || 1048576,
          coverUrl: doc.previewDataUrl || doc.layers[0]?.thumbnailUrl,
          isStarred: options?.isStarred ?? false,
          fileType: openedExt || undefined,
          width: doc.dimensions?.width,
          height: doc.dimensions?.height,
          dpi: doc.dimensions?.dpi,
          isSaved: true,
          handle: fileHandle,
        }).catch(console.warn);

        showToast(
          openedExt === '.sora'
            ? t('Migrated legacy {name} (read-only) — save as .ink', { name: file.name })
            : restoredTimelapse.enabled
              ? restoredTimelapse.frameCount > 0
                ? t('Opened {name} — time-lapse resumed ({count} frames)', {
                    name: file.name,
                    count: restoredTimelapse.frameCount,
                  })
                : t('Opened {name} — time-lapse resumed', { name: file.name })
              : t('Opened {name}', { name: file.name })
        );
        if (doc.skippedCorrectionLayers) {
          void uiStoreActions.alertDialogInTurn({
            title: t('Correction Layers Left Out'),
            message: t(
              '{count} correction layer(s) of "{name}" were not imported. Colors can differ from Clip Studio Paint.',
              { count: doc.skippedCorrectionLayers, name: file.name }
            ),
          });
        }
      } catch (err: unknown) {
        if (insertedPlaceholderDocId && !committedNewDoc) {
          const remaining = useDocumentStore
            .getState()
            .documents.filter((d) => d.id !== insertedPlaceholderDocId);
          const restoredActiveId =
            priorActiveIdBeforePlaceholder &&
            remaining.some((d) => d.id === priorActiveIdBeforePlaceholder)
              ? priorActiveIdBeforePlaceholder
              : remaining[remaining.length - 1]?.id ?? null;
          documentStoreActions.commitDocumentState({
            documents: remaining,
            activeDocumentId: restoredActiveId,
          });
          if (remaining.length === 0) {
            uiStoreActions.setAppView('home');
          } else {
            uiStoreActions.setAppView(priorAppViewBeforePlaceholder);
          }
        }
        if (nativeOpenedDocId && !committedNewDoc && isNativeCanvasActive()) {
          const fallbackActiveId = useDocumentStore.getState().activeDocumentId;
          if (fallbackActiveId && fallbackActiveId !== nativeOpenedDocId) {
            void switchNativeDocument(fallbackActiveId);
          }
          void closeNativeDocument(nativeOpenedDocId);
        }
        if (options?.rethrowOnError) {
          throw err;
        }
        console.error('Failed to open file:', err);
        const errMsg = err instanceof Error ? err.message : String(err);
        void uiStoreActions.alertDialogInTurn({
          title: t('Could Not Open File'),
          message: t('Could not open "{name}".', { name: file.name }),
          detail: errMsg || t('Unsupported or corrupted file.'),
        });
      } finally {
        uiStoreActions.setLoading(false, '');
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
      }
    },
    [handleCreateNewCanvas, loadDocument, resetHistory, resetZoomAndCenter, showToast]
  );

  const handleSelectDocument = useCallback(
    (id: string) => {
      const storeState = useDocumentStore.getState();
      if (id === storeState.activeDocumentId) {
        uiStoreActions.setAppView('workspace');
        return;
      }
      const doc = storeState.documents.find((d) => d.id === id);
      if (!doc) return;
      if (useUiStore.getState().isResizeCanvasModalOpen) {
        uiStoreActions.setResizeCanvasModalOpen(false);
      }
      if (useUiStore.getState().isCanvasTextureModalOpen) {
        uiStoreActions.setCanvasTextureModalOpen(false);
      }
      if (doc.defaultFrequency) {
        setDefaultToneFrequency(doc.defaultFrequency);
      }
      const prevActiveId = storeState.activeDocumentId;
      const canSnapshotPrev =
        Boolean(prevActiveId) &&
        prevActiveId !== id &&
        layersSessionIdRef.current === prevActiveId &&
        layersRef.current.length > 0;
      const prevSnapshotLayers = canSnapshotPrev ? layersRef.current : null;
      const prevSnapshotActiveLayerId = canSnapshotPrev ? activeLayerIdRef.current : '';

      const nextLayers = doc.layers || [];
      const resolvedNextActiveLayerId =
        doc.activeLayerId && nextLayers.some((l) => l.id === doc.activeLayerId)
          ? doc.activeLayerId
          : nextLayers.find((l) => l.type === 'raster')?.id || nextLayers[0]?.id || '';
      const nextSavedFileInfo =
        doc.savedFileInfo && doc.savedFileInfo.extension
          ? {
              name: doc.savedFileInfo.name,
              handle: doc.savedFileInfo.handle,
              ...(doc.savedFileInfo.path ? { path: doc.savedFileInfo.path } : {}),
              extension: doc.savedFileInfo.extension,
            }
          : null;

      switchDocumentSession(id, nextLayers, resolvedNextActiveLayerId, doc.dimensions);
      documentStoreActions.commitDocumentState({
        ...(prevSnapshotLayers && prevActiveId
          ? {
              documents: (prev) =>
                prev.map((d) =>
                  d.id === prevActiveId
                    ? {
                        ...d,
                        layers: prevSnapshotLayers,
                        activeLayerId: prevSnapshotActiveLayerId || d.activeLayerId,
                      }
                    : d
                ),
            }
          : {}),
        activeDocumentId: id,
        dimensions: doc.dimensions,
        colorMode: doc.colorMode,
        canvasTexture: sanitizeCanvasTextureSettings(doc.canvasTexture),
        documentName: doc.name,
        activeLayerId: resolvedNextActiveLayerId,
        savedFileInfo: nextSavedFileInfo,
        perspectiveRuler: doc.perspectiveRuler ?? null,
        straightRuler: doc.straightRuler ?? null,
        animationTimeline: doc.animation ?? null,
      });
      uiStoreActions.setAppView('workspace');
      needsAdaptiveFitRef.current = true;
      pendingFitDimsRef.current = doc.dimensions;
      resetZoomAndCenter(doc.dimensions);
    },
    [resetZoomAndCenter, setDefaultToneFrequency, switchDocumentSession]
  );

  const closeDocumentImmediate = useCallback(
    (id: string) => {
      clipRulerNoticeRef.current.delete(id);
      const storeState = useDocumentStore.getState();
      // Continuous Scroll — EngineCore's world layout is engine-global: when
      // closing a notebook document, clear the world clamp and ghost slots
      // immediately so stale bounds never constrain the next document.
      const closingDoc = storeState.documents.find((d) => d.id === id);
      if (closingDoc?.notebook) {
        void clearNativeWorldLayout().catch(() => {});
        void clearNativeNeighborPageSlots(id).catch(() => {});
      }
      const curActiveId = storeState.activeDocumentId;
      if (id === curActiveId && useUiStore.getState().isResizeCanvasModalOpen) {
        uiStoreActions.setResizeCanvasModalOpen(false);
      }
      if (id === curActiveId && useUiStore.getState().isCanvasTextureModalOpen) {
        uiStoreActions.setCanvasTextureModalOpen(false);
      }
      const next = storeState.documents.filter((d) => d.id !== id);
      if (id !== curActiveId) {
        documentStoreActions.setDocuments(next);
      } else if (next.length > 0) {
        const nextActive = next[next.length - 1];
        if (nextActive.defaultFrequency) {
          setDefaultToneFrequency(nextActive.defaultFrequency);
        }
        const nextLayers = nextActive.layers || [];
        const resolvedNextActiveLayerId =
          nextActive.activeLayerId && nextLayers.some((l) => l.id === nextActive.activeLayerId)
            ? nextActive.activeLayerId
            : nextLayers.find((l) => l.type === 'raster')?.id || nextLayers[0]?.id || '';
        const nextSavedFileInfo =
          nextActive.savedFileInfo && nextActive.savedFileInfo.extension
            ? {
                name: nextActive.savedFileInfo.name,
                handle: nextActive.savedFileInfo.handle,
                ...(nextActive.savedFileInfo.path ? { path: nextActive.savedFileInfo.path } : {}),
                extension: nextActive.savedFileInfo.extension,
              }
            : null;
        switchDocumentSession(
          nextActive.id,
          nextLayers,
          resolvedNextActiveLayerId,
          nextActive.dimensions
        );
        documentStoreActions.commitDocumentState({
          documents: next,
          activeDocumentId: nextActive.id,
          dimensions: nextActive.dimensions,
          colorMode: nextActive.colorMode,
          canvasTexture: sanitizeCanvasTextureSettings(nextActive.canvasTexture),
          documentName: nextActive.name,
          activeLayerId: resolvedNextActiveLayerId,
          savedFileInfo: nextSavedFileInfo,
          perspectiveRuler: nextActive.perspectiveRuler ?? null,
          straightRuler: nextActive.straightRuler ?? null,
          animationTimeline: nextActive.animation ?? null,
        });
        needsAdaptiveFitRef.current = true;
        pendingFitDimsRef.current = nextActive.dimensions;
        resetZoomAndCenter(nextActive.dimensions);
      } else {
        documentStore.setActiveDocument(null);
        clearDocument();
        documentStoreActions.commitDocumentState({
          documents: [],
          activeDocumentId: null,
          canvasTexture: null,
          documentName: '',
          activeLayerId: '',
          savedFileInfo: null,
          perspectiveRuler: null,
          straightRuler: null,
          animationTimeline: null,
        });
        // The page list of an open project stays in reach.
        uiStoreActions.setAppView(useProjectStore.getState().project ? 'workspace' : 'home');
      }
      if (id) {
        artworkTimeTracker.removeDocument(id);
        globalTimelapseManager.detachSession(id).catch(console.warn);
        documentStore.closeSession(id).catch(console.warn);
        recoveryService.closeSession(id).catch(console.warn);
        if (isNativeCanvasActive()) {
          void closeNativeDocument(id);
        }
      }
    },
    [clearDocument, resetZoomAndCenter, setDefaultToneFrequency, switchDocumentSession]
  );

  const handleCloseDocument = useCallback(
    (id: string) => {
      const targetDoc = useDocumentStore.getState().documents.find((d) => d.id === id);
      if (!targetDoc) return;
      if (targetDoc.isDirty) {
        requestDocumentClosePrompt(id);
        return;
      }
      closeDocumentImmediate(id);
    },
    [closeDocumentImmediate]
  );

  const handleRestoreCrashedSession = useCallback(
    async (session: CrashedSessionInfo) => {
      try {
        // TASK-210 — web branch: replay the committed manifest + uncheckpointed
        // WAL from OPFS and hydrate the engine from the `.ink` raster snapshot
        // when the checkpoint captured one. recoveryService.loadSessionData
        // inflates the WAL payloads; no Tauri stub on this path.
        if (isWebEngineMode()) {
          const replay = await recoveryService.loadSessionData(session.session_id);
          const manifest = JSON.parse(replay.manifest_json) as Record<string, any>;
          const baseLayers = Array.isArray(manifest.layers) ? manifest.layers : [];
          const { layers: replayedLayers, activeLayerId } = replayWebWalEntries(
            baseLayers,
            replay.wal_entries
          );
          const restoredLayers = replayedLayers as unknown as LayerItem[];
          const restoredName =
            (typeof manifest.documentName === 'string' ? manifest.documentName : 'Untitled')
              .replace(/\*+$/, '')
              .trim() || 'Untitled';
          const restoredDims: CanvasDimensions = {
            width: typeof manifest.width === 'number' ? manifest.width : 1920,
            height: typeof manifest.height === 'number' ? manifest.height : 1080,
            dpi: typeof manifest.dpi === 'number' ? manifest.dpi : 300,
          };
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const restoredColorMode: any =
            typeof manifest.colorMode === 'string' ? manifest.colorMode : 'rgb';
          // Engine hydration: full raster fidelity from the `.ink` snapshot when
          // present; otherwise the React-side (replayed) layers seed the canvas.
          const stored = await webDocumentStorage.loadDocument(session.session_id);
          const inkBytes = stored?.inkBytes ?? null;
          if (!inkBytes) {
            loadDocument(
              {
                name: restoredName,
                dimensions: restoredDims,
                colorMode: restoredColorMode,
                layers: restoredLayers,
              },
              session.session_id,
              true
            );
          } else if (isEngineBackendActive()) {
            // Engine already up: hydrate directly (unchanged behavior).
            await openNativeDocumentBytes(
              session.session_id,
              `${session.session_id}.ink`,
              inkBytes
            );
          }
          const resolvedActiveLayerId =
            activeLayerId ||
            ((restoredLayers.find((l) => (l as { type?: string }).type === 'raster')?.id as string) ||
              (restoredLayers[0]?.id as string) ||
              '');
          const restoredWorkTimeMs =
            typeof manifest.workTimeMs === 'number' ? manifest.workTimeMs : 0;
          artworkTimeTracker.initDocument(session.session_id, restoredWorkTimeMs);
          const restoredDoc: DocumentTab = {
            id: session.session_id,
            name: restoredName,
            isDirty: true,
            dimensions: restoredDims,
            colorMode: restoredColorMode,
            layers: restoredLayers,
            activeLayerId: resolvedActiveLayerId,
            perspectiveRuler: (manifest.perspectiveRuler as any) ?? null,
            straightRuler: (manifest.straightRuler as any) ?? null,
            animation: (manifest.animationTimeline as any) ?? undefined,
            workTimeMs: restoredWorkTimeMs,
          };
          documentStoreActions.commitDocumentState({
            documents: (prev) => [
              restoredDoc,
              ...prev.filter((d) => d.id !== session.session_id),
            ],
            activeDocumentId: session.session_id,
            dimensions: restoredDims,
            colorMode: restoredColorMode,
            documentName: restoredName,
            activeLayerId: resolvedActiveLayerId,
            savedFileInfo: null,
            perspectiveRuler: (manifest.perspectiveRuler as any) ?? null,
            straightRuler: (manifest.straightRuler as any) ?? null,
            animationTimeline: (manifest.animationTimeline as any) ?? null,
          });
          if (inkBytes && !isEngineBackendActive()) {
            // Engine not up yet — the restore prompt can be clicked on the
            // welcome screen before any canvas mounts. Enter the workspace
            // first (the canvas mount starts the engine and binds the WebGPU
            // surface; the module itself is eagerly preloaded at startup), and
            // hold the loading guard so the engine-ready auto-hydration cannot
            // clobber the restored layers before the snapshot lands.
            uiStoreActions.setLoading(true, t('Restoring Canvas...'));
            try {
              uiStoreActions.setAppView('workspace');
              const ready = await waitForWebEngineReady(20_000);
              if (!ready) {
                throw new Error('Web engine did not become ready in time');
              }
              await openNativeDocumentBytes(
                session.session_id,
                `${session.session_id}.ink`,
                inkBytes
              );
            } finally {
              uiStoreActions.setLoading(false, '');
            }
          }
          uiStoreActions.setAppView('workspace');
          needsAdaptiveFitRef.current = true;
          pendingFitDimsRef.current = restoredDims;
          resetZoomAndCenter(restoredDims);
          uiStoreActions.setRecoveryModal(false);
          uiStoreActions.setCrashedSessions((prev) =>
            prev.filter((s) => s.session_id !== session.session_id)
          );
          showToast(t('Restored "{name}"', { name: restoredName }));
          return;
        }
        // Phase 6 Zero-Copy Rust Recovery: replays INKG v1 snapshot + TD v1 WAL directly in Rust!
        const restoredMeta = await nativeRecoveryRestore(
          session.session_id,
          session.session_id
        );
        const restoredLayers = restoredMeta.layers.map(fromNativeLayerNodeMeta);
        const restoredDims: CanvasDimensions = restoredMeta.dimensions;
        const restoredPersp = (restoredMeta.perspectiveRuler as any) ?? null;
        const restoredStraight = (restoredMeta.straightRuler as any) ?? null;
        let restoredAnim = sanitizeLoadedAnimationTimeline(restoredMeta.animationTimeline as any);
        parkLoadedAnimationTimeline(session.session_id, restoredMeta.animationTimeline);
        if (
          !restoredAnim &&
          !isDisabledAnimationTimelineMarker(restoredMeta.animationTimeline) &&
          restoredLayers.filter((l) => (l.id || '').startsWith('layer-cel-')).length >= 2
        ) {
          restoredAnim = recoverAnimationTimelineFromCelLayers(restoredLayers);
        }
        const restoredCanvasTexture = sanitizeCanvasTextureSettings(restoredMeta.canvasTexture);
        const restoredName = (restoredMeta.name || 'Untitled').replace(/\*+$/, '').trim() || 'Untitled';
        const resolvedRestoredActiveLayerId =
          restoredMeta.activeLayerId ||
          restoredLayers.find((l) => l.type === 'raster')?.id ||
          restoredLayers[0]?.id ||
          '';

        const prevActiveId = useDocumentStore.getState().activeDocumentId;
        const canSnapshotPrev =
          Boolean(prevActiveId) &&
          prevActiveId !== session.session_id &&
          layersSessionIdRef.current === prevActiveId &&
          layersRef.current.length > 0;
        const prevSnapshotLayers = canSnapshotPrev ? layersRef.current : null;
        const prevSnapshotActiveLayerId = canSnapshotPrev ? activeLayerIdRef.current : '';

        loadDocument(
          {
            name: restoredMeta.name,
            dimensions: restoredDims,
            colorMode: restoredMeta.colorMode,
            layers: restoredLayers,
          },
          session.session_id,
          true
        );
        if (restoredMeta.activeLayerId) {
          setActiveLayerId(restoredMeta.activeLayerId);
        }
        if (typeof restoredMeta.defaultToneFrequency === 'number' && restoredMeta.defaultToneFrequency > 0) {
          setDefaultToneFrequency(restoredMeta.defaultToneFrequency);
        }
        const restoredWorkTimeMs = sanitizeWorkTimeMs(restoredMeta.workTimeMs);
        artworkTimeTracker.initDocument(session.session_id, restoredWorkTimeMs);
        const restoredDoc: DocumentTab = {
          id: session.session_id,
          name: restoredName,
          isDirty: true,
          dimensions: restoredDims,
          colorMode: restoredMeta.colorMode,
          defaultFrequency: restoredMeta.defaultToneFrequency || undefined,
          layers: restoredLayers,
          activeLayerId: resolvedRestoredActiveLayerId,
          perspectiveRuler: restoredPersp,
          straightRuler: restoredStraight,
          animation: restoredAnim ?? undefined,
          canvasTexture: restoredCanvasTexture,
          workTimeMs: restoredWorkTimeMs,
        };
        documentStoreActions.commitDocumentState({
          documents: (prev) => {
            const syncedPrev =
              prevSnapshotLayers && prevActiveId
                ? prev.map((d) =>
                    d.id === prevActiveId
                      ? {
                          ...d,
                          layers: prevSnapshotLayers,
                          activeLayerId: prevSnapshotActiveLayerId || d.activeLayerId,
                        }
                      : d
                  )
                : prev;
            const filtered = syncedPrev.filter((d) => d.id !== session.session_id);
            return [restoredDoc, ...filtered];
          },
          activeDocumentId: session.session_id,
          dimensions: restoredDims,
          colorMode: restoredMeta.colorMode,
          canvasTexture: restoredCanvasTexture,
          documentName: restoredName,
          activeLayerId: resolvedRestoredActiveLayerId,
          savedFileInfo: null,
          perspectiveRuler: restoredPersp,
          straightRuler: restoredStraight,
          animationTimeline: restoredAnim,
        });
        uiStoreActions.setAppView('workspace');
        needsAdaptiveFitRef.current = true;
        pendingFitDimsRef.current = restoredDims;
        resetZoomAndCenter(restoredDims);
        uiStoreActions.setRecoveryModal(false);
        uiStoreActions.setCrashedSessions((prev) =>
          prev.filter((s) => s.session_id !== session.session_id)
        );
        showToast(t('Restored "{name}"', { name: restoredName }));
      } catch (err: unknown) {
        console.error('[Recovery] Restore error:', err);
        const msg = err instanceof Error ? err.message : String(err);
        void uiStoreActions.alertDialog({
          title: t('Recovery Failed'),
          message: t('Failed to restore crashed session.'),
          detail: msg,
        });
      }
    },
    [loadDocument, resetZoomAndCenter, setDefaultToneFrequency, showToast, setActiveLayerId]
  );

  const handleDiscardCrashedSession = useCallback(
    async (session: CrashedSessionInfo) => {
      try {
        await recoveryService.discardCrashedSession(session.session_id);
        await globalTimelapseManager.removeSession(session.session_id).catch(() => {});
        let remainingCount = 0;
        uiStoreActions.setCrashedSessions((prev) => {
          const next = prev.filter((s) => s.session_id !== session.session_id);
          remainingCount = next.length;
          return next;
        });
        if (remainingCount === 0) {
          uiStoreActions.setRecoveryModal(false);
        }
        showToast(t('Crashed session discarded'));
      } catch (err: unknown) {
        console.warn('[Recovery] Discard error:', err);
      }
    },
    [showToast]
  );

  const handleDiscardAllCrashedSessions = useCallback(
    async (sessionsToDiscard: CrashedSessionInfo[]) => {
      if (!sessionsToDiscard || sessionsToDiscard.length === 0) {
        uiStoreActions.setCrashedSessions([]);
        uiStoreActions.setRecoveryModal(false);
        return;
      }
      try {
        const sessionIds = sessionsToDiscard.map((s) => s.session_id);
        const { discardedIds, failedIds } =
          await recoveryService.discardAllCrashedSessions(sessionIds);
        const discardedSet = new Set(discardedIds);

        await Promise.allSettled(
          discardedIds.map((sessionId) => globalTimelapseManager.removeSession(sessionId))
        );

        let remainingCount = 0;
        uiStoreActions.setCrashedSessions((prev) => {
          const next = prev.filter((s) => !discardedSet.has(s.session_id));
          remainingCount = next.length;
          return next;
        });
        if (remainingCount === 0) {
          uiStoreActions.setRecoveryModal(false);
        }

        if (failedIds.length > 0) {
          showToast(
            t('Discarded {discarded} of {total} crashed sessions', {
              discarded: discardedIds.length,
              total: sessionIds.length,
            })
          );
        } else {
          showToast(
            discardedIds.length === 1
              ? t('Crashed session discarded')
              : t('Discarded all {count} crashed sessions', { count: discardedIds.length })
          );
        }
      } catch (err: unknown) {
        console.warn('[Recovery] Discard all error:', err);
      }
    },
    [showToast]
  );

  const handleRenameDocument = useCallback(
    (id: string, newName: string) => {
      const cleanName = newName.replace(/\*+$/, '').trim();
      if (!cleanName) return;
      documentStoreActions.setDocuments((prev) =>
        prev.map((d) => (d.id === id ? { ...d, name: cleanName } : d))
      );
      globalTimelapseManager.setDocumentName(id, cleanName);
      if (id === activeDocumentId) {
        documentStoreActions.setDocumentName(cleanName);
      }
      // TASK-210 — web: keep doc-meta.json + the IndexedDB catalog in sync so the
      // rename survives reload/bundle export. Best effort; a lock conflict (doc
      // open in another tab) is surfaced, never a silent failure.
      if (isWebEngineMode()) {
        webDocumentStorage.renameDocument(id, cleanName).catch((err) => {
          if (err instanceof WebStorageLockConflictError) {
            showToast(t('This document is open in another tab — rename not saved'));
          } else {
            console.warn('[web] renameDocument failed:', err);
          }
        });
      }
    },
    [activeDocumentId, showToast]
  );

  const promptOpenFile = useCallback(
    async (options?: OpenFileDialogOptions) => {
      if (isTauriDesktop()) {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const initialDir = options?.initialDir || getRememberedSaveDir('project') || undefined;
          const picked = await invoke<NativePickOpenPathResponse>('native_pick_open_path', {
            filters: OPEN_FILE_DIALOG_FILTERS.map((f) => ({ ...f, name: t(f.name) })),
            defaultFilterIndex: 0,
            title: t('Open File'),
            initialDir: initialDir ?? null,
          });
          if (picked?.canceled) {
            return;
          }
          if (picked?.path) {
            const chosenPath = picked.path;
            const dir = picked.directory || getParentDirectory(chosenPath);
            if (dir) {
              rememberSaveDir('project', dir);
            }
            if (isProjectPath(chosenPath)) {
              await projectManager.open(chosenPath);
              return;
            }
            const existing = findOpenDocumentBySourcePath(
              useDocumentStore.getState().documents,
              chosenPath
            );
            if (existing) {
              handleSelectDocument(existing.id);
              showToast(t('Switched to {name}', { name: existing.name }));
              return;
            }
            const chosenFileName = picked.fileName || extractFilenameFromPath(chosenPath);
            const fallbackMeta = resolveRecentFallbackMatch(
              options?.recentFallback,
              chosenFileName,
              chosenPath
            );
            if (
              isNativeCanvasActive() &&
              isRealNativeDiskPath(chosenPath) &&
              isNativeZeroCopyOpenFormat(chosenPath)
            ) {
              // Zero-copy native disk open: skip `read_file_binary` + JS `File` buffer copy
              const descriptorFile = createZeroCopyPathDescriptorFile(chosenPath, chosenFileName);
              await handleProcessFile(descriptorFile, {
                sourcePath: chosenPath,
                ...fallbackMeta,
              });
            } else {
              try {
                const file = await readTauriPathAsFile(chosenPath);
                await handleProcessFile(file, {
                  sourcePath: chosenPath,
                  ...fallbackMeta,
                });
              } catch (readErr: unknown) {
                console.error('Failed to open selected file:', chosenPath, readErr);
                const errMsg = readErr instanceof Error ? readErr.message : String(readErr);
                void uiStoreActions.alertDialogInTurn({
                  title: t('Could Not Open File'),
                  message: t('Could not open "{name}".', { name: chosenFileName || chosenPath }),
                  detail: errMsg || t('File could not be read.'),
                });
              }
            }
            return;
          }
        } catch (err: unknown) {
          console.warn('native_pick_open_path failed, falling back to browser file picker:', err);
        }
      }

      const pickerWindow = typeof window !== 'undefined' ? (window as PickerWindow) : undefined;
      if (pickerWindow && typeof pickerWindow.showOpenFilePicker === 'function') {
        try {
          const [handle] = await pickerWindow.showOpenFilePicker({
            types: OPEN_FILE_PICKER_TYPES.map((item) => ({
              ...item,
              description: t(item.description),
            })),
            multiple: false,
          });
          if (!handle) return;
          const file = await handle.getFile();
          const fallbackMeta = resolveRecentFallbackMatch(options?.recentFallback, file.name);
          await handleProcessFile(file, { handle, ...fallbackMeta });
          return;
        } catch (err: unknown) {
          if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') {
            return;
          }
          console.warn('showOpenFilePicker failed, falling back to file input:', err);
        }
      }
      fileInputRef.current?.click();
    },
    [handleProcessFile, handleSelectDocument, showToast]
  );

  const handleTriggerOpenFile = useCallback(() => {
    void promptOpenFile();
  }, [promptOpenFile]);

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) {
        handleProcessFile(file);
      }
    },
    [handleProcessFile]
  );

  const buildSaveData = useCallback(
    (onProgress?: (p: SaveProgress) => void): SaveDocumentData => {
      const docStoreState = useDocumentStore.getState();
      const curDocId = docStoreState.activeDocumentId || activeDocumentId;
      const cleanNameForSave = sanitizeDocumentStem(
        docStoreState.documentName || documentName,
        'Untitled'
      );
      const liveLayers = layersRef.current;
      const tlMeta = globalTimelapseManager.getRecoveryMetadata(curDocId);
      artworkTimeTracker.flush(curDocId);
      const workTimeMs = artworkTimeTracker.getWorkTimeMs(curDocId);
      return {
        name: cleanNameForSave,
        dimensions: docStoreState.dimensions,
        colorMode: docStoreState.colorMode,
        layers: liveLayers,
        getEffectiveOpacity: (layer) => computeEffectiveOpacityForLayers(liveLayers, layer),
        isLayerEffectivelyVisible: (layer) => computeLayerVisibleForLayers(liveLayers, layer),
        tabId: curDocId || undefined,
        perspectiveRuler: docStoreState.perspectiveRuler,
        straightRuler: docStoreState.straightRuler,
        animationTimeline: docStoreState.animationTimeline,
        timelapse: tlMeta,
        timelapseFrameProvider: globalTimelapseManager.createPersistenceProvider(curDocId),
        workTimeMs,
        onProgress,
      };
    },
    [activeDocumentId, documentName]
  );

  const handleSaveDocumentById = useCallback(
    async (docId: string): Promise<SaveDocumentResult> => {
      if (savingDocIdsRef.current.has(docId)) {
        return 'canceled';
      }
      const storeState = useDocumentStore.getState();
      const targetDoc = storeState.documents.find((d) => d.id === docId);
      if (!targetDoc) return 'error';

      savingDocIdsRef.current.add(docId);
      // Edits that arrive while the save runs may be missing in the file
      const editCount = getDocumentEditCount(docId);
      const isUpToDate = () => getDocumentEditCount(docId) === editCount;
      try {
        const isActive = storeState.activeDocumentId === docId;
        const docLayers = isActive ? layersRef.current : targetDoc.layers;
        const docDims = isActive ? storeState.dimensions : targetDoc.dimensions;
        const docColorMode = isActive ? storeState.colorMode : targetDoc.colorMode;
        const docSavedInfo = isActive
          ? storeState.savedFileInfo ?? targetDoc.savedFileInfo ?? null
          : targetDoc.savedFileInfo ?? null;
        const cleanNameForSave = sanitizeDocumentStem(
          docSavedInfo?.name || targetDoc.name,
          'Untitled'
        );
        const tlMeta = globalTimelapseManager.getRecoveryMetadata(docId);
        artworkTimeTracker.flush(docId);
        const docWorkTimeMs = artworkTimeTracker.getWorkTimeMs(docId);

        const onProgress = (p: SaveProgress) => {
          uiStoreActions.setLoading(true, `${p.message} (${p.percent}%)`);
        };

        const docData: SaveDocumentData = {
          name: cleanNameForSave,
          dimensions: docDims,
          colorMode: docColorMode,
          layers: docLayers,
          getEffectiveOpacity: (layer) => computeEffectiveOpacityForLayers(docLayers, layer),
          isLayerEffectivelyVisible: (layer) => computeLayerVisibleForLayers(docLayers, layer),
          tabId: docId,
          perspectiveRuler: isActive
            ? storeState.perspectiveRuler
            : targetDoc.perspectiveRuler ?? null,
          straightRuler: isActive
            ? storeState.straightRuler
            : targetDoc.straightRuler ?? null,
          animationTimeline:
            targetDoc.animation !== undefined
              ? targetDoc.animation
              : isActive
                ? storeState.animationTimeline
                : null,
          timelapse: tlMeta,
          timelapseFrameProvider: globalTimelapseManager.createPersistenceProvider(docId),
          workTimeMs: docWorkTimeMs,
          onProgress,
        };

        const preferredExt = newFileExtension(docSavedInfo?.extension);
        const initialDir = getParentDirectory(docSavedInfo?.path ?? targetDoc.sourcePath);

        const applySavedMetadata = (
          info: {
            name: string;
            handle?: any;
            path?: string;
            extension: string;
            size?: number;
            previewDataUrl?: string;
          },
          updateHandle: boolean
        ) => {
          const latestActiveId = useDocumentStore.getState().activeDocumentId;
          if (latestActiveId === docId) {
            if (updateHandle) {
              documentStoreActions.setSavedFileInfo(info);
            }
            documentStoreActions.setDocumentName(info.name);
          }
          documentStoreActions.setDocuments((prev) =>
            prev.map((d) =>
              d.id === docId
                ? {
                    ...d,
                    name: info.name,
                    dimensions: docDims,
                    colorMode: docColorMode,
                    ...(updateHandle ? { savedFileInfo: info } : {}),
                    ...(info.path ? { sourcePath: info.path } : {}),
                    isDirty: !isUpToDate(),
                    workTimeMs: docWorkTimeMs,
                  }
                : d
            )
          );
          if (isUpToDate()) void recoveryService.markCleanSaved(docId).catch(console.warn);
          globalTimelapseManager.linkDocumentSave(docId, {
            documentName: info.name,
            sourcePath: info.path || `InkStudio\\${info.name}`,
          });
          saveRecentDocument({
            id: docId,
            title: info.name,
            path: info.path || `InkStudio\\${info.name}`,
            size: info.size || 1572864,
            coverUrl: info.previewDataUrl || docLayers[0]?.thumbnailUrl,
            isStarred: false,
            fileType: info.extension,
            width: docDims?.width,
            height: docDims?.height,
            dpi: docDims?.dpi,
            isSaved: true,
            handle: info.handle,
          }).catch(console.warn);
          showToast(t('Saved to {name}', { name: info.name }));
        };

        const isClip = docSavedInfo?.extension.toLowerCase() === '.clip';
        const hasDirectTarget =
          !isClip && Boolean(docSavedInfo?.handle || isRealNativeDiskPath(docSavedInfo?.path));

        // `.clip`: writes the drawing into the original file. What it cannot store goes to `.ink`.
        const clipTarget = isClip ? docSavedInfo?.path : undefined;
        if (clipTarget && isRealNativeDiskPath(clipTarget)) {
          // Asked before saving: closing a document drops its rulers right after
          const rulers = [
            docData.perspectiveRuler && 'perspective',
            docData.straightRuler && 'straight',
          ]
            .filter(Boolean)
            .join();
          if (!rulers) clipRulerNoticeRef.current.delete(docId);
          if (rulers && clipRulerNoticeRef.current.get(docId) !== rulers) {
            uiStoreActions.setLoading(false, '');
            const proceed = await uiStoreActions.confirmDialog({
              title: t('Rulers are not stored in .clip files'),
              message: t('To keep the rulers, cancel and save a copy as an .ink file.'),
              confirmLabel: t('Save without rulers'),
            });
            if (!proceed) return 'canceled';
            clipRulerNoticeRef.current.set(docId, rulers);
          }
          try {
            uiStoreActions.setLoading(true, t('Saving {name}...', { name: docSavedInfo!.name }));
            // A timeline from a collaborator is only known here, not to the engine
            if (docData.animationTimeline && !isDisabledAnimationTimelineMarker(docData.animationTimeline)) {
              throw new Error(t('An animation timeline cannot be stored in a .clip file'));
            }
            const saved = await saveNativeClipDocument(docId, clipTarget);
            applySavedMetadata(
              {
                name: docSavedInfo!.name,
                path: clipTarget,
                extension: '.clip',
                size: saved.bytesWritten,
                previewDataUrl: saved.previewDataUrl ?? undefined,
              },
              false
            );
            return 'saved';
          } catch (err: unknown) {
            uiStoreActions.setLoading(false, '');
            const reason = err instanceof Error ? err.message : String(err);
            const saveAsInk = await uiStoreActions.confirmDialog({
              title: t('Save Failed'),
              message: t('"{name}" was not changed. Save the drawing as an .ink file instead?', {
                name: docSavedInfo!.name,
              }),
              detail: reason,
              confirmLabel: t('Save As .ink'),
            });
            if (!saveAsInk) return 'canceled';
          } finally {
            uiStoreActions.setLoading(false, '');
          }
        }

        // TASK-210 — web branch: persist to OPFS (catalog + manifest + best-effort
        // `.ink` raster snapshot tied into the same pointer commit point) instead
        // of the native disk/dialog path. A lock conflict (another tab holds the
        // document) is surfaced as a read-only notice, never a silent crash.
        if (isWebEngineMode()) {
          try {
            uiStoreActions.setLoading(true, t('Saving...'));
            // Best-effort raster snapshot via the engine serialize binding. If it
            // fails, SKIP the OPFS checkpoint (do NOT truncate the WAL, do NOT
            // delete the last good snapshot) and keep the document dirty so the
            // user can retry. Guardrail: never truncate the WAL if the snapshot
            // fails.
            let inkBytes: Uint8Array | null;
            try {
              inkBytes = await webSerializeInk(docId);
            } catch {
              inkBytes = null;
            }
            if (!inkBytes || inkBytes.byteLength === 0) {
              showToast(
                t(
                  'Save deferred — the raster could not be serialized. Your changes are kept in the recovery log; please retry.'
                )
              );
              return 'error';
            }
            // Build the OPFS manifest from the live document state, stripping
            // non-serializable transient layer fields (mask canvas / thumbnails)
            // so it matches recoveryService's manifest shape (open/recovery agree).
            const cleanLayers = docLayers.map(
              ({ maskCanvas: _mc, maskThumbnailUrl: _mt, ...rest }) => ({
                ...rest,
                thumbnailUrl: '',
              })
            );
            const manifest = {
              sessionId: docId,
              documentName: cleanNameForSave,
              width: docDims.width,
              height: docDims.height,
              dpi: docDims.dpi,
              colorMode: docColorMode,
              layers: cleanLayers,
              activeLayerId:
                (isActive
                  ? useDocumentStore.getState().activeLayerId
                  : targetDoc.activeLayerId) || cleanLayers[0]?.id || '',
              timestamp: Date.now(),
              workTimeMs: docWorkTimeMs,
              timelapse: tlMeta ?? null,
              perspectiveRuler: docData.perspectiveRuler ?? null,
              straightRuler: docData.straightRuler ?? null,
              animationTimeline: docData.animationTimeline ?? null,
            };
            // TASK-214 — persist the notebook model alongside the ink snapshot
            // so multi-page state survives OPFS save + reopen (doc-meta carrier).
            const notebookMetaPayload = buildNotebookDocMeta({
              name: cleanNameForSave,
              dimensions: docDims,
              notebook: targetDoc.notebook ?? null,
            });
            // TASK-214 — page consistency: when saving on Page 2+, also write
            // the active page's ink to `pages/<activePageId>.ink` so pages
            // never overwrite each other on reopen (the snapshot carries the
            // active page; `pages/*.ink` carries the inactive pages).
            if (targetDoc.notebook && targetDoc.notebook.pages.length > 0) {
              const nbPages = targetDoc.notebook.pages;
              const activeIndex = Math.max(
                0,
                Math.min(nbPages.length - 1, targetDoc.notebook.activePageIndex ?? 0)
              );
              const activePage = nbPages[activeIndex];
              if (activePage && activeIndex > 0) {
                try {
                  await webDocumentStorage.writePageInk(docId, activePage.id, inkBytes);
                } catch (err) {
                  console.warn('[webStorage] Failed to persist active page ink:', err);
                }
              }
            }
            // TASK-214 — Page-1 cover thumbnail (Recent Projects). The
            // Page-1 guard lives inside captureSaveThumbnail: viewing Page 2+
            // never overwrites an existing Page-1 cover.
            const thumbnail = await captureSaveThumbnail(docId, {
              notebook: targetDoc.notebook ?? null,
              inkBytes,
            });
            await webDocumentStorage.saveDocument(
              docId,
              {
                manifest,
                title: cleanNameForSave,
                inkBytes,
                meta: notebookMetaPayload,
                thumbnail,
              },
              { truncateWal: true }
            );
            applySavedMetadata(
              {
                name: `${cleanNameForSave}.ink`,
                extension: '.ink',
                size: inkBytes?.byteLength ?? 0,
              },
              true
            );
            void recoveryService.markCleanSaved(docId);
            return 'saved';
          } catch (err: unknown) {
            if (err instanceof WebStorageLockConflictError) {
              showToast(
                t('This document is open in another tab — changes saved locally when possible')
              );
              return 'canceled';
            }
            const msg = err instanceof Error ? err.message : String(err);
            void uiStoreActions.alertDialog({
              title: t('Save Failed'),
              message: t('Failed to save file.'),
              detail: msg,
            });
            return 'error';
          } finally {
            uiStoreActions.setLoading(false, '');
          }
        }

        // Phase 2 Native Rust Direct `.ink` Save: reads sparse tiles straight from crates/ink-engine
        // with Rayon parallel compression and atomic disk write — ZERO JS pixel transfer!
        if (isNativeCanvasActive() && preferredExt.toLowerCase() === '.ink') {
          try {
            uiStoreActions.setLoading(true, t('Saving .ink project...'));
            // Always flush JS-owned document metadata (animation timeline, rulers, timelapse,
            // work time) to the native Rust Document BEFORE writing `.ink` so Ctrl+S / File -> Save
            // never drops timeline cels or rulers!
            await syncNativeDocumentMeta(docId, {
              name: cleanNameForSave,
              perspectiveRuler: docData.perspectiveRuler ?? null,
              straightRuler: docData.straightRuler ?? null,
              animationTimeline: docData.animationTimeline
                ? { ...docData.animationTimeline, isPlaying: false }
                : null,
              timelapse: docData.timelapse ?? null,
              workTimeMs: docData.workTimeMs,
            }).catch((err) =>
              console.warn('[Save] Failed to sync native doc metadata before .ink save:', err)
            );
            const nativeSave =
              hasDirectTarget && isRealNativeDiskPath(docSavedInfo?.path)
                ? await saveNativeInkDocument(docId, docSavedInfo!.path!)
                : await saveNativeInkDocumentWithDialog(
                    docId,
                    `${cleanNameForSave}.ink`,
                    initialDir
                  );
            if (!nativeSave.path) {
              return 'canceled';
            }
            const fileName = nativeSave.path.split(/[\\/]/).pop() || `${cleanNameForSave}.ink`;
            applySavedMetadata(
              {
                name: fileName,
                path: nativeSave.path,
                extension: '.ink',
                size: nativeSave.bytesWritten,
                previewDataUrl: nativeSave.previewDataUrl ?? undefined,
              },
              true
            );
            return 'saved';
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            void uiStoreActions.alertDialog({
              title: t('Save Failed'),
              message: t('Failed to save file.'),
              detail: msg,
            });
            return 'error';
          } finally {
            uiStoreActions.setLoading(false, '');
          }
        }

        if (!hasDirectTarget || docSavedInfo?.extension?.toLowerCase() === '.sora') {
          try {
            const info = await promptSaveAs(docData, preferredExt, true, { initialDir });
            applySavedMetadata(info, true);
            return 'saved';
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg === 'Save canceled') {
              return 'canceled';
            }
            void uiStoreActions.alertDialog({
              title: t('Save Failed'),
              message: t('Failed to save file.'),
              detail: msg,
            });
            return 'error';
          } finally {
            uiStoreActions.setLoading(false, '');
          }
        }

        try {
          const saveRes = await saveToExistingHandle(docData, docSavedInfo!);
          applySavedMetadata(
            {
              name: docSavedInfo!.name,
              handle: docSavedInfo!.handle,
              ...(docSavedInfo!.path ? { path: docSavedInfo!.path } : {}),
              extension: docSavedInfo!.extension,
              size: saveRes.size,
              previewDataUrl: saveRes.previewDataUrl,
            },
            false
          );
          return 'saved';
        } catch (err: unknown) {
          console.warn('Direct handle/path save failed, prompting with Save As:', err);
          try {
            const info = await promptSaveAs(docData, preferredExt, true, { initialDir });
            applySavedMetadata(info, true);
            return 'saved';
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            if (msg === 'Save canceled') {
              return 'canceled';
            }
            void uiStoreActions.alertDialog({
              title: t('Save Failed'),
              message: t('Failed to save file.'),
              detail: msg,
            });
            return 'error';
          }
        } finally {
          uiStoreActions.setLoading(false, '');
        }
      } finally {
        savingDocIdsRef.current.delete(docId);
      }
    },
    [showToast]
  );

  const handleSave = useCallback(async () => {
    const currentId = useDocumentStore.getState().activeDocumentId;
    if (!currentId) return;
    await handleSaveDocumentById(currentId);
  }, [handleSaveDocumentById]);

  const handleSaveAs = useCallback(async () => {
    const currentId = activeDocumentId;
    if (currentId && savingDocIdsRef.current.has(currentId)) return;
    if (currentId) savingDocIdsRef.current.add(currentId);

    const onProgress = (p: SaveProgress) => {
      uiStoreActions.setLoading(true, `${p.message} (${p.percent}%)`);
    };
    const targetDocId = currentId || activeDocumentId;
    const editCount = getDocumentEditCount(targetDocId ?? '');
    const isUpToDate = () => getDocumentEditCount(targetDocId ?? '') === editCount;
    const docData = buildSaveData(onProgress);

    try {
      const defaultExt = newFileExtension(savedFileInfo?.extension);
      const activeDoc = useDocumentStore
        .getState()
        .documents.find((d) => d.id === activeDocumentId);
      const initialDir = getParentDirectory(savedFileInfo?.path ?? activeDoc?.sourcePath);

      const info = await promptSaveAs(docData, defaultExt, true, { initialDir });
      if (useDocumentStore.getState().activeDocumentId === targetDocId) {
        documentStoreActions.setSavedFileInfo(info);
        documentStoreActions.setDocumentName(info.name);
      }
      documentStoreActions.setDocuments((prev) =>
        prev.map((d) =>
          d.id === targetDocId
            ? {
                ...d,
                name: info.name,
                dimensions: docData.dimensions,
                colorMode: docData.colorMode,
                savedFileInfo: info,
                ...(info.path ? { sourcePath: info.path } : {}),
                isDirty: !isUpToDate(),
                workTimeMs: docData.workTimeMs,
              }
            : d
        )
      );
      if (targetDocId && isUpToDate()) {
        void recoveryService.markCleanSaved(targetDocId).catch(console.warn);
      }
      globalTimelapseManager.linkDocumentSave(targetDocId, {
        documentName: info.name,
        sourcePath: info.path || `InkStudio\\${info.name}`,
      });
      saveRecentDocument({
        id: targetDocId || `doc-${Date.now()}`,
        title: info.name,
        path: info.path || `InkStudio\\${info.name}`,
        size: info.size || 1572864,
        coverUrl: info.previewDataUrl || docData.layers[0]?.thumbnailUrl,
        isStarred: false,
        fileType: info.extension,
        width: docData.dimensions.width,
        height: docData.dimensions.height,
        dpi: docData.dimensions.dpi,
        isSaved: true,
        handle: info.handle,
      }).catch(console.warn);
      showToast(t('Saved as {name}', { name: info.name }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== 'Save canceled') {
        void uiStoreActions.alertDialog({
          title: t('Save Failed'),
          message: t('Failed to save file.'),
          detail: msg,
        });
      }
    } finally {
      if (currentId) savingDocIdsRef.current.delete(currentId);
      uiStoreActions.setLoading(false, '');
    }
  }, [activeDocumentId, buildSaveData, savedFileInfo, showToast]);

  const handleSaveIncremental = useCallback(async () => {
    const storeState = useDocumentStore.getState();
    const currentId = storeState.activeDocumentId || activeDocumentId;
    if (!currentId || savingDocIdsRef.current.has(currentId)) return;
    const activeDoc = storeState.documents.find((d) => d.id === currentId);
    // The copy would take the name of the next page, and the tab would leave the project
    if (findPageIndexOfDocument(useProjectStore.getState().project, activeDoc) >= 0) {
      showToast(t('Pages of a comic project have no incremental copies. Duplicate the page instead.'));
      return;
    }
    savingDocIdsRef.current.add(currentId);

    const onProgress = (p: SaveProgress) => {
      uiStoreActions.setLoading(true, `${p.message} (${p.percent}%)`);
    };
    const editCount = getDocumentEditCount(currentId);
    const isUpToDate = () => getDocumentEditCount(currentId) === editCount;
    const docData = buildSaveData(onProgress);

    try {
      const docSavedInfo = storeState.savedFileInfo ?? activeDoc?.savedFileInfo ?? null;
      const preferredExt = newFileExtension(docSavedInfo?.extension);
      const sourcePath = isRealNativeDiskPath(docSavedInfo?.path)
        ? docSavedInfo!.path!
        : isRealNativeDiskPath(activeDoc?.sourcePath)
          ? activeDoc!.sourcePath!
          : null;
      const initialDir = getParentDirectory(sourcePath);

      const applyIncrementalMetadata = (info: {
        name: string;
        handle?: FileSystemFileHandleLike;
        path?: string;
        extension: string;
        size?: number;
        previewDataUrl?: string;
      }) => {
        if (useDocumentStore.getState().activeDocumentId === currentId) {
          documentStoreActions.setSavedFileInfo(info);
          documentStoreActions.setDocumentName(info.name);
        }
        documentStoreActions.setDocuments((prev) =>
          prev.map((d) =>
            d.id === currentId
              ? {
                  ...d,
                  name: info.name,
                  dimensions: docData.dimensions,
                  colorMode: docData.colorMode,
                  savedFileInfo: info,
                  ...(info.path ? { sourcePath: info.path } : {}),
                  isDirty: !isUpToDate(),
                  workTimeMs: docData.workTimeMs,
                }
              : d
          )
        );
        if (isUpToDate()) void recoveryService.markCleanSaved(currentId).catch(console.warn);
        globalTimelapseManager.linkDocumentSave(currentId, {
          documentName: info.name,
          sourcePath: info.path || `InkStudio\\${info.name}`,
        });
        saveRecentDocument({
          id: currentId,
          title: info.name,
          path: info.path || `InkStudio\\${info.name}`,
          size: info.size || 1572864,
          coverUrl: info.previewDataUrl || docData.layers[0]?.thumbnailUrl,
          isStarred: false,
          fileType: info.extension,
          width: docData.dimensions.width,
          height: docData.dimensions.height,
          dpi: docData.dimensions.dpi,
          isSaved: true,
          handle: info.handle,
        }).catch(console.warn);
        showToast(t('Saved incremental copy: {name}', { name: info.name }));
      };

      // Fast Path A: Direct native Rust `.ink` incremental save in the same folder (zero dialog!)
      // Web never takes this path — there is no native disk path to increment from
      // (`isRealNativeDiskPath` rejects web placeholder paths), and the native
      // Rust command has no web backend. Web incremental copies fall through to
      // Path C (browser `.ink` download via the engine serializer).
      if (
        !isWebEngineMode() &&
        isNativeCanvasActive() &&
        preferredExt.toLowerCase() === '.ink' &&
        sourcePath
      ) {
        uiStoreActions.setLoading(true, t('Saving incremental copy...'));
        await syncNativeDocumentMeta(currentId, {
          name: docData.name,
          perspectiveRuler: docData.perspectiveRuler ?? null,
          straightRuler: docData.straightRuler ?? null,
          animationTimeline: docData.animationTimeline
            ? { ...docData.animationTimeline, isPlaying: false }
            : null,
          timelapse: docData.timelapse ?? null,
          workTimeMs: docData.workTimeMs,
        }).catch(() => {});
        const nativeSave = await saveNativeInkDocumentIncremental(currentId, sourcePath);
        if (!nativeSave.path) return;
        const fileName =
          nativeSave.path.split(/[\\/]/).pop() || `${buildNextIncrementalStem(docData.name)}.ink`;
        applyIncrementalMetadata({
          name: fileName,
          path: nativeSave.path,
          extension: '.ink',
          size: nativeSave.bytesWritten,
          previewDataUrl: nativeSave.previewDataUrl ?? undefined,
        });
        return;
      }

      // Fast Path B: Direct Tauri sibling incremental save for non-.ink formats (.psd, .png, etc.)
      if (isTauriEnvironment() && sourcePath) {
        uiStoreActions.setLoading(true, t('Saving incremental copy...'));
        const prepared = await prepareNativeIncrementalSavePath(sourcePath, preferredExt);
        const saveRes = await saveToExistingHandle(
          { ...docData, name: sanitizeDocumentStem(prepared.fileName, docData.name) },
          {
            name: prepared.fileName,
            path: prepared.path,
            extension: prepared.extension,
          }
        );
        applyIncrementalMetadata({
          name: prepared.fileName,
          path: prepared.path,
          extension: prepared.extension,
          size: saveRes.size,
          previewDataUrl: saveRes.previewDataUrl,
        });
        return;
      }

      // Fallback Path C: Unsaved document or web runtime -> Save As pre-filled with incremented name
      const nextStem = buildNextIncrementalStem(docSavedInfo?.name || docData.name, 'Untitled');
      const info = await promptSaveAs({ ...docData, name: nextStem }, preferredExt, true, {
        initialDir,
      });
      applyIncrementalMetadata(info);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== 'Save canceled') {
        void uiStoreActions.alertDialog({
          title: t('Save Failed'),
          message: t('Failed to save incremental copy.'),
          detail: msg,
        });
      }
    } finally {
      savingDocIdsRef.current.delete(currentId);
      uiStoreActions.setLoading(false, '');
    }
  }, [activeDocumentId, buildSaveData, showToast]);

  const handleExportImage = useCallback(async () => {
    const cleanNameForSave = sanitizeDocumentStem(documentName, 'artwork');
    const onProgress = (p: SaveProgress) => {
      uiStoreActions.setLoading(true, `${p.message} (${p.percent}%)`);
    };
    const docData = buildSaveData(onProgress);
    const activeDoc = useDocumentStore
      .getState()
      .documents.find((d) => d.id === activeDocumentId);
    const initialDir = getParentDirectory(savedFileInfo?.path ?? activeDoc?.sourcePath);

    try {
      const exportedName = await promptExportPngImage(docData, cleanNameForSave, { initialDir });
      showToast(t('Exported image to {name}', { name: exportedName }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== 'Export canceled') {
        void uiStoreActions.alertDialog({
          title: t('Export Failed'),
          message: t('Failed to export image.'),
          detail: msg,
        });
      }
    } finally {
      uiStoreActions.setLoading(false, '');
    }
  }, [activeDocumentId, buildSaveData, documentName, savedFileInfo?.path, showToast]);

  const handleSelectWelcomeDocument = useCallback(
    async (doc: RecentDocument) => {
      if (isProjectPath(doc.path)) {
        await projectManager.open(doc.path);
        return;
      }
      const openDocs = useDocumentStore.getState().documents;
      const openDoc =
        openDocs.find((d) => d.id === doc.id) ??
        (doc.path ? findOpenDocumentBySourcePath(openDocs, doc.path) : undefined);
      if (openDoc) {
        handleSelectDocument(openDoc.id);
        return;
      }

      const hasRealDiskPath = isRealNativeDiskPath(doc.path);

      if (isTauriDesktop() && hasRealDiskPath) {
        if (isNativeCanvasActive() && isNativeZeroCopyOpenFormat(doc.path)) {
          // Zero-copy native disk open: let Rust read & parse directly from `doc.path`
          try {
            const descriptorFile = createZeroCopyPathDescriptorFile(doc.path, doc.title);
            await handleProcessFile(descriptorFile, {
              sourcePath: doc.path,
              docId: doc.id,
              isStarred: doc.isStarred,
              fileSizeHint: doc.size,
              rethrowOnError: true,
            });
            return;
          } catch (err) {
            console.warn('Direct zero-copy disk open via native engine failed:', err);
            const errMsg = err instanceof Error ? err.message : String(err);
            const isDiskAccessError =
              /not found|no such file|cannot find|os error 2|os error 3|os error 5|permission denied|not authorized|access is denied|access denied|does not exist|inaccessible|failed to resolve canonical|outside allowed|failed to read|could not read|failed to open/i.test(
                errMsg
              );
            if (!isDiskAccessError) {
              void uiStoreActions.alertDialogInTurn({
                title: t('Could Not Open File'),
                message: t('Could not open "{name}".', { name: doc.title || doc.path }),
                detail: errMsg || t('Unsupported or corrupted file.'),
              });
              return;
            }
          }
        } else {
          try {
            const file = await readTauriPathAsFile(doc.path);
            const pathExt = getExtensionLower(doc.path);
            const titleExt = doc.title ? getExtensionLower(doc.title) : '';
            const namedFile =
              doc.title && doc.title !== file.name && (!pathExt || titleExt === pathExt)
                ? new File([file], doc.title, { type: file.type })
                : file;
            await handleProcessFile(namedFile, {
              sourcePath: doc.path,
              docId: doc.id,
              isStarred: doc.isStarred,
            });
            return;
          } catch (err) {
            console.warn('Direct disk read via Tauri failed:', err);
          }
        }
      }

      if (doc.handle && typeof doc.handle.getFile === 'function') {
        try {
          let permission: 'granted' | 'denied' | 'prompt' = 'granted';
          if (typeof doc.handle.queryPermission === 'function') {
            permission = await doc.handle.queryPermission({ mode: 'read' });
            if (permission !== 'granted' && typeof doc.handle.requestPermission === 'function') {
              permission = await doc.handle.requestPermission({ mode: 'read' });
            }
          }
          if (permission === 'granted') {
            const file = await doc.handle.getFile();
            await handleProcessFile(file, {
              handle: doc.handle,
              sourcePath: doc.path,
              docId: doc.id,
              isStarred: doc.isStarred,
            });
            return;
          }
          showToast(t('Permission denied to open "{title}"', { title: doc.title }));
          return;
        } catch (err) {
          console.warn('Direct FileSystemFileHandle read failed:', err);
        }
      }

      showToast(t('Cannot reopen "{title}" directly — select the file to open', { title: doc.title }));
      void promptOpenFile({
        initialDir: hasRealDiskPath ? getParentDirectory(doc.path) : undefined,
        recentFallback: {
          id: doc.id,
          title: doc.title,
          path: doc.path,
          isStarred: doc.isStarred,
        },
      });
    },
    [handleProcessFile, handleSelectDocument, promptOpenFile, showToast]
  );

  // TASK-210 — open a stored OPFS document from the web catalog: read its
  // `.ink` raster snapshot and route it through the standard file-open flow
  // (handleProcessFile → openNativeDocumentBytes → open_ink_bytes on web).
  // TASK-214 — the notebook model rides `doc-meta.json` (the carrier that
  // travels WITH the bundle), so a multi-page `.noteink` document is restored
  // with all pages / active page / PdfLinked sources even when the OPFS
  // display name lacks the `.noteink` suffix or the catalog was wiped.
  const handleOpenSavedDocument = useCallback(
    async (docId: string, title: string) => {
      // TASK-210 — if this document is already open in a tab, switch to it
      // instead of re-opening: handleProcessFile mints a NEW docId for an
      // already-open id, which would create a duplicate catalog entry on save.
      if (useDocumentStore.getState().documents.some((d) => d.id === docId)) {
        handleSelectDocument(docId);
        return;
      }
      try {
        const stored = await webDocumentStorage.loadDocument(docId);
        if (!stored?.inkBytes) {
          showToast(t('This saved document has no raster snapshot to open'));
          return;
        }
        // Defensive: a missing/corrupt doc-meta degrades to a plain
        // single-page open (the document still opens — no notebook chrome).
        let notebook: NotebookDocumentMeta | null = null;
        try {
          const docMeta = await webDocumentStorage.readDocumentMeta(docId);
          notebook = extractNotebookFromDocMeta(docMeta?.meta);
        } catch (err) {
          console.warn('[webStorage] doc-meta read failed; opening as single page:', err);
        }
        const file = new File([stored.inkBytes as unknown as BlobPart], `${docId}.ink`, {
          type: 'application/octet-stream',
        });
        await handleProcessFile(file, { docId, notebook });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        void uiStoreActions.alertDialog({
          title: t('Could Not Open File'),
          message: t('Could not open "{name}".', { name: title || docId }),
          detail: msg,
        });
      }
    },
    [handleProcessFile, handleSelectDocument, showToast]
  );

  const handleOpenFilePaths = useCallback(
    (paths: readonly string[]): Promise<void> => {
      const requested = paths.filter(
        (p): p is string => typeof p === 'string' && p.trim().length > 0
      );
      // Only one project can be open. It opens its page through this queue, so it stays out of it.
      const projectPath = requested.filter(isProjectPath).pop();
      const validPaths = requested.filter((p) => !isProjectPath(p));
      if (validPaths.length === 0) {
        return projectPath ? projectManager.open(projectPath) : Promise.resolve();
      }

      const run = async () => {
        for (const filePath of validPaths) {
          // If this file is already open in a tab, focus that tab instead of duplicating it.
          const existing = findOpenDocumentBySourcePath(
            useDocumentStore.getState().documents,
            filePath
          );
          if (existing) {
            handleSelectDocument(existing.id);
            showToast(t('Switched to {name}', { name: existing.name }));
            continue;
          }

          if (
            isNativeCanvasActive() &&
            isRealNativeDiskPath(filePath) &&
            isNativeZeroCopyOpenFormat(filePath)
          ) {
            // Zero-copy native disk open: skip `read_file_binary` + JS `File` buffer copy
            const descriptorFile = createZeroCopyPathDescriptorFile(filePath);
            await handleProcessFile(descriptorFile, { sourcePath: filePath });
          } else {
            try {
              const file = await readTauriPathAsFile(filePath);
              await handleProcessFile(file, { sourcePath: filePath });
            } catch (err: unknown) {
              console.error('Failed to open file from OS path:', filePath, err);
              const errMsg = err instanceof Error ? err.message : String(err);
              void uiStoreActions.alertDialogInTurn({
                title: t('Could Not Open File'),
                message: t('Could not open "{name}".', { name: filePath }),
                detail: errMsg || t('File could not be read.'),
              });
            }
          }
        }
      };

      const next = openFileQueueRef.current.then(run, run);
      openFileQueueRef.current = next;
      return projectPath ? next.then(() => projectManager.open(projectPath)) : next;
    },
    [handleProcessFile, handleSelectDocument, showToast]
  );

  return {
    fileInputRef,
    pasteFileInputRef,
    import3DFileInputRef,
    needsAdaptiveFitRef,
    pendingFitDimsRef,
    handleViewportReady,
    handleCreateNewCanvas,
    handlePreviewCanvasTexture,
    handleApplyCanvasTexture,
    handleCopySelectedLayer,
    handlePasteSelectedLayer,
    handleDeleteSelectedLayer,
    handleTriggerPasteFromFile,
    handlePasteFileInputChange,
    handleTriggerImport3DFile,
    handleImport3DFileInputChange,
    handleResizeCanvas,
    handleUpdateSettings,
    handleProcessFile,
    handleOpenFilePaths,
    handleSelectDocument,
    handleCloseDocument,
    handleForceCloseDocument: closeDocumentImmediate,
    handleRestoreCrashedSession,
    handleDiscardCrashedSession,
    handleDiscardAllCrashedSessions,
    handleRenameDocument,
    handleTriggerOpenFile,
    handleFileInputChange,
    handleSave,
    handleSaveDocumentById,
    handleSaveAs,
    handleSaveIncremental,
    handleExportImage,
    handleSelectWelcomeDocument,
    handleOpenSavedDocument,
  };
}

export interface DocumentLifecycleManagerProps {
  layers: LayerItem[];
  layersSessionId?: string | null;
  activeLayerId: string;
  resetToNewCanvas: (
    dims: CanvasDimensions,
    bgColor: string,
    mode: CanvasColorMode,
    defaultFreq: number,
    docId: string,
    canvasTexture?: CanvasTextureSettings | null,
    workingLayerType?: 'raster' | 'vector'
  ) => { layers: LayerItem[]; activeLayerId: string };
  onSelectDocument: (id: string) => void;
  onOpenFilePaths?: (paths: readonly string[]) => Promise<void>;
  onCreateNewCanvas?: (options: NewCanvasOptions) => void;
}

/**
 * Headless lifecycle coordinator: handles startup crash recovery detection,
 * OS file-association launch & single-instance file open events,
 * WAL checkpointing, tile memory budget sync, active document tab metadata synchronization,
 * and app close confirmation guard.
 */
export const DocumentLifecycleManager: React.FC<DocumentLifecycleManagerProps> = React.memo(
  ({
    layers,
    layersSessionId,
    activeLayerId,
    resetToNewCanvas,
    onSelectDocument,
    onOpenFilePaths,
    onCreateNewCanvas,
  }) => {
    const documents = useDocumentStore((s) => s.documents);
    const activeDocumentId = useDocumentStore((s) => s.activeDocumentId);
    const dimensions = useDocumentStore((s) => s.dimensions);
    const colorMode = useDocumentStore((s) => s.colorMode);
    const documentName = useDocumentStore((s) => s.documentName);
    const appSettings = useUiStore((s) => s.appSettings);
    const appClosePrompt = useUiStore((s) => s.appClosePrompt);
    const appView = useUiStore((s) => s.appView);
    const isLoadingFile = useUiStore((s) => s.isLoadingFile);

    // 1. Scan for unfinalized crashed WAL sessions on launch
    useEffect(() => {
      void reportSplashProgress(85, 'Restoring workspace...');
      recoveryService
        .checkForCrashedSessions()
        .then((sessions) => {
          if (sessions && sessions.length > 0) {
            uiStoreActions.setRecoveryModal(true, sessions);
          }
        })
        .catch((err) => {
          console.warn('[Recovery] Error scanning for crashed sessions:', err);
        });
    }, []);

    // 2. Synchronize tile RAM, undo RAM, inactive tab offload, and memory telemetry hooks
    useEffect(() => {
      documentStore.setTileBudgetMb(appSettings.tileMemoryBudgetMb || 1024);
      documentStore.setSharedUndoRamStepsBudget(appSettings.undoRamSteps || 15);
      documentStore.setOffloadInactiveUndoOnSwitch(appSettings.offloadInactiveTabs);
      const syncNativeBudget = () => {
        if (!isNativeCanvasActive()) return;
        void setNativeMemoryBudget({
          ramBudgetMb: appSettings.tileMemoryBudgetMb || 1024,
          vramBudgetMb: vramBudgetMbFromPreset(appSettings.gpuTexturePoolPreset),
          maxHistorySteps: appSettings.maxHistorySteps || 50,
          offloadInactiveTabs: appSettings.offloadInactiveTabs !== false,
        });
      };
      syncNativeBudget();
      const unsubActive = subscribeNativeCanvasActive((active) => {
        if (active) syncNativeBudget();
      });
      const unsubReady = subscribeNativeEngineReady((status) => {
        if (!status?.active) return;
        syncNativeBudget();
        // If a user opened/created a blank document while the splash watchdog revealed `main`
        // early before DX12 finished initializing, hydrate that document in Rust automatically!
        const docState = useDocumentStore.getState();
        const activeId = docState.activeDocumentId;
        const activeTab = docState.documents.find((d) => d.id === activeId);
        if (!activeId || !activeTab) return;
        void (async () => {
          if (useUiStore.getState().isLoadingFile) return;
          const existing = await getNativeDocumentState(activeId);
          if (existing) return;
          if (useUiStore.getState().isLoadingFile) return;
          if (useDocumentStore.getState().activeDocumentId !== activeTab.id) return;
          const latestBg = useUiStore.getState().appSettings.defaultBgColor || '#ffffff';
          const { layers: nextLayers, activeLayerId: nextActiveLayerId } = resetToNewCanvas(
            activeTab.dimensions,
            latestBg,
            activeTab.colorMode,
            activeTab.defaultFrequency || 60,
            activeTab.id,
            activeTab.canvasTexture ?? null,
            // Keep the hydration seed consistent with the create-time default:
            // notebook docs get the Vector working layer, canvases stay raster.
            activeTab.notebook ? 'vector' : 'raster'
          );
          documentStoreActions.setDocuments((prev) =>
            prev.map((d) =>
              d.id === activeTab.id
                ? { ...d, layers: nextLayers, activeLayerId: nextActiveLayerId }
                : d
            )
          );
        })();
      });
      return () => {
        unsubActive();
        unsubReady();
      };
    }, [
      appSettings.tileMemoryBudgetMb,
      appSettings.gpuTexturePoolPreset,
      appSettings.maxHistorySteps,
      appSettings.undoRamSteps,
      appSettings.offloadInactiveTabs,
    ]);

    useEffect(() => {
      let cachedNativeStats: NativeMemoryStats | null = null;
      const refreshNativeMemoryStats = async () => {
        if (!isNativeCanvasActive()) return null;
        const stats = await getNativeMemoryStats();
        if (stats) {
          cachedNativeStats = stats;
        }
        return stats;
      };
      void refreshNativeMemoryStats();

      performanceManager.registerMemoryHooks({
        getActiveTileBytes: () => cachedNativeStats?.ramTotalBytes ?? 0,
        getTileBudgetBytes: () =>
          (cachedNativeStats && cachedNativeStats.ramBudgetBytes > 0
            ? cachedNativeStats.ramBudgetBytes
            : null) ??
          (useUiStore.getState().appSettings.tileMemoryBudgetMb || 1024) * 1024 * 1024,
        getUndoStats: () => {
          const fallback = documentStore.getUndoMemoryStats();
          return cachedNativeStats
            ? { ...fallback, ramSteps: cachedNativeStats.historyEntryCount }
            : fallback;
        },
        getActiveSessionIds: () => documentStore.getActiveSessionIds(),
        purgeTiles: async () => {
          if (!isNativeCanvasActive()) return documentStore.purgeTileMemory();
          const stats = await purgeNativeMemory();
          if (!stats) return 0;
          cachedNativeStats = stats;
          // The native purge also drops the GPU tile pool: LZ4 re-allocates the tiles it
          // compresses, so cached GPU copies would otherwise be stale.
          return { freedBytes: stats.freedBytes ?? 0, flushedGpu: true };
        },
        purgeUndo: () => documentStore.purgeUndoMemory(),
        flushBrushGpuCaches: () => {
          if (isNativeCanvasActive()) {
            void flushNativeGpuPool();
          }
        },
        refreshNativeMemoryStats,
      });

      let cancelled = false;
      const current = useUiStore.getState().appSettings;
      // Auto profile from hardware plus the adapter the canvas engine really runs on (an engine
      // that fell back to its CPU renderer needs the compact software profile even with a GPU listed).
      const applyAutoProfile = (
        hw: SystemHardwareInfo,
        nativeAdapter: NativeAdapterHint | null
      ): AppSettings | null => {
        const latest = useUiStore.getState().appSettings;
        if (latest.autoOptimizePerformance === false) return null;
        const rec = computeRecommendedSettings(hw, nativeAdapter);
        const next: AppSettings = { ...latest, ...rec.settings };
        const changed = (Object.keys(rec.settings) as Array<keyof AppSettings>).some(
          (k) => latest[k] !== next[k]
        );
        if (changed) {
          uiStoreActions.updateAppSettings(next);
          documentStore.setTileBudgetMb(next.tileMemoryBudgetMb || 1024);
          documentStore.setSharedUndoRamStepsBudget(next.undoRamSteps || 15);
          documentStore.setOffloadInactiveUndoOnSwitch(next.offloadInactiveTabs);
        }
        return next;
      };
      let unsubscribeEngineActive: (() => void) | null = null;
      if (current.autoOptimizePerformance !== false) {
        performanceManager
          .detectHardwareInfo(false)
          .then(async (hw) => {
            if (cancelled) return;
            const nativeAdapter = await performanceManager.getNativeAdapterHint();
            if (cancelled) return;
            const next = applyAutoProfile(hw, nativeAdapter);
            void performanceManager.syncDesktopBackendConfig(next ?? current);
            if (nativeAdapter) return;
            // The engine was not up yet: recalibrate once it reports its adapter.
            const recalibrate = async (active: boolean) => {
              if (!active || cancelled) return;
              unsubscribeEngineActive?.();
              unsubscribeEngineActive = null;
              const hint = await performanceManager.getNativeAdapterHint();
              if (!hint || cancelled) return;
              const recalibrated = applyAutoProfile(hw, hint);
              if (recalibrated) void performanceManager.syncDesktopBackendConfig(recalibrated);
            };
            if (isNativeCanvasActive()) {
              void recalibrate(true);
            } else {
              unsubscribeEngineActive = subscribeNativeCanvasActive((active) => {
                void recalibrate(active);
              });
            }
          })
          .catch(() => {
            void performanceManager.syncDesktopBackendConfig(current);
          });
      } else {
        void performanceManager.syncDesktopBackendConfig(current);
      }

      return () => {
        cancelled = true;
        unsubscribeEngineActive?.();
        performanceManager.registerMemoryHooks(null);
      };
    }, []);

    // 3. Open OS-associated launch files (cold + single-instance warm events), and honor
    // the user's configured Startup Mode ('home' | 'new-canvas' | 'workspace').
    const onOpenFilePathsRef = useRef(onOpenFilePaths);
    onOpenFilePathsRef.current = onOpenFilePaths;
    const onCreateNewCanvasRef = useRef(onCreateNewCanvas);
    onCreateNewCanvasRef.current = onCreateNewCanvas;
    const startupModeAppliedRef = useRef(false);

    useEffect(() => {
      const applyConfiguredStartupMode = () => {
        if (startupModeAppliedRef.current) return;
        startupModeAppliedRef.current = true;
        if (useDocumentStore.getState().documents.length > 0) return;
        const latestSettings = useUiStore.getState().appSettings;
        const mode = latestSettings.startupMode ?? 'home';
        if (mode === 'new-canvas' && onCreateNewCanvasRef.current) {
          onCreateNewCanvasRef.current({
            name: 'Untitled',
            width: latestSettings.defaultWidth,
            height: latestSettings.defaultHeight,
            dpi: latestSettings.defaultDpi,
            aspectRatioPreset: 'custom',
            aspectRatioX: latestSettings.defaultWidth,
            aspectRatioY: latestSettings.defaultHeight,
            lockAspectRatio: Boolean(latestSettings.defaultLockRatio),
            colorMode: latestSettings.defaultColorMode,
            backgroundColor: latestSettings.defaultBgColor || '#ffffff',
          });
        } else if (mode === 'workspace') {
          uiStoreActions.setAppView('workspace');
        } else {
          uiStoreActions.setAppView('home');
        }
      };

      if (!isTauriEnvironment()) {
        applyConfiguredStartupMode();
        return;
      }

      let disposed = false;
      let unlisten: (() => void) | undefined;

      void (async () => {
        // 1) Attach single-instance warm open-file listener AND await native DX12 engine
        // readiness FIRST so `isNativeCanvasActive()` is true before opening cold-launch OS files
        // (prevents blank transparent fallback canvas!).
        const [stop] = await Promise.all([
          listenForOpenFiles((paths) => {
            if (disposed) return;
            void onOpenFilePathsRef.current?.(paths);
          }),
          initNativeEngineBridge().catch(() => false),
        ]);
        if (disposed) {
          stop();
          return;
        }
        unlisten = stop;

        // 2) Atomically mark frontend ready and drain any cold-launch OS file args (e.g. double-clicked .ink)
        const pendingPaths = await takePendingOpenFiles();
        if (disposed) return;

        if (pendingPaths.length > 0 && onOpenFilePathsRef.current) {
          startupModeAppliedRef.current = true;
          await onOpenFilePathsRef.current(pendingPaths);
        } else {
          applyConfiguredStartupMode();
        }
      })();

      return () => {
        disposed = true;
        unlisten?.();
      };
    }, []);

    // 4. Sync active document recovery session & WAL periodic checkpointing
    const recoveryStateRef = useRef({
      documents,
      documentName,
      dimensions,
      colorMode,
      layers,
      activeLayerId,
    });
    recoveryStateRef.current = {
      documents,
      documentName,
      dimensions,
      colorMode,
      layers,
      activeLayerId,
    };

    useEffect(() => {
      if (!activeDocumentId) return;
      const st = recoveryStateRef.current;
      const initDoc = st.documents.find((d) => d.id === activeDocumentId);
      if (!initDoc) return;

      recoveryService.initSession(activeDocumentId, () => {
        const cur = recoveryStateRef.current;
        const doc = cur.documents.find((d) => d.id === activeDocumentId);
        const storeState = useDocumentStore.getState();
        const isStillActive = storeState.activeDocumentId === activeDocumentId;
        const rawAnim =
          doc?.animation !== undefined
            ? doc.animation
            : isStillActive
              ? storeState.animationTimeline
              : null;
        return {
          sessionId: activeDocumentId,
          documentName: doc?.name || cur.documentName || 'Untitled Document',
          width: cur.dimensions.width || doc?.dimensions.width || 1920,
          height: cur.dimensions.height || doc?.dimensions.height || 1080,
          dpi: cur.dimensions.dpi || doc?.dimensions.dpi || 600,
          colorMode: cur.colorMode || doc?.colorMode || 'color',
          layers: cur.layers.length > 0 ? cur.layers : doc?.layers || [],
          activeLayerId: cur.activeLayerId || doc?.activeLayerId || '',
          timestamp: Date.now(),
          workTimeMs: artworkTimeTracker.getWorkTimeMs(activeDocumentId),
          timelapse: globalTimelapseManager.getRecoveryMetadata(activeDocumentId),
          perspectiveRuler: isStillActive
            ? storeState.perspectiveRuler
            : doc?.perspectiveRuler ?? null,
          straightRuler: isStillActive ? storeState.straightRuler : doc?.straightRuler ?? null,
          animationTimeline: rawAnim ? { ...rawAnim, isPlaying: false } : null,
          canvasTexture: isStillActive
            ? storeState.canvasTexture ?? null
            : doc?.canvasTexture ?? null,
          // TASK-214 — the notebook model rides every manifest so web
          // checkpoints/initSession rebuild doc-meta without dropping pages.
          notebook: doc?.notebook ?? null,
        };
      });
    }, [activeDocumentId]);

    // 5. Keep active document tab's metadata (layers, activeLayerId, dimensions, colorMode) in sync
    useEffect(() => {
      if (!activeDocumentId) return;
      // Isolation guard: never write layers belonging to a different/transitioning document
      // into the currently active document tab's metadata.
      if (layersSessionId !== undefined && layersSessionId !== activeDocumentId) return;
      documentStoreActions.setActiveLayerId(activeLayerId);
      documentStoreActions.setDocuments((prev) => {
        const curr = prev.find((d) => d.id === activeDocumentId);
        if (!curr) return prev;
        const dimsSame =
          curr.dimensions.width === dimensions.width &&
          curr.dimensions.height === dimensions.height &&
          curr.dimensions.dpi === dimensions.dpi;
        if (
          curr.layers === layers &&
          curr.activeLayerId === activeLayerId &&
          dimsSame &&
          curr.colorMode === colorMode
        ) {
          return prev;
        }
        return prev.map((d) =>
          d.id === activeDocumentId
            ? {
                ...d,
                layers,
                activeLayerId,
                dimensions: dimsSame ? d.dimensions : dimensions,
                colorMode,
              }
            : d
        );
      });
    }, [layers, layersSessionId, activeLayerId, activeDocumentId, dimensions, colorMode]);

    // 6. Intercept OS/window close requests (Alt+F4, taskbar close, WM close) and protect
    //    against accidental page reloads (Ctrl+R, Cmd+R, F5, context-menu Reload, browser back/forward)
    //    in BOTH Tauri desktop and web browser environments.
    useEffect(() => {
      const uninstallReloadGuard = installReloadGuard({
        getDocuments: () => useDocumentStore.getState().documents,
        isFinalizingClose: () => isFinalizingAppClose(),
        isDrawingActive: () => recoveryService.getIsDrawingActive(),
        shouldNotifyBlockedKey: (e) => {
          const uiState = useUiStore.getState();
          if (uiState.isSettingsModalOpen) return false;
          const matched = shortcutManager.matchEvent(e, uiState.appSettings.shortcuts);
          return !matched;
        },
        onBlockedReloadShortcut: () => {
          const docs = useDocumentStore.getState().documents;
          const hasDirty = docs.some((d) => Boolean(d.isDirty));
          uiStoreActions.showToast(
            hasDirty
              ? t('Page reload blocked to protect unsaved artwork')
              : t('Page reload is disabled in Ink Studio')
          );
        },
      });

      if (!isTauriEnvironment()) {
        return uninstallReloadGuard;
      }

      let disposed = false;
      let unlisten: (() => void) | undefined;

      void import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) =>
          getCurrentWindow().onCloseRequested((event) => {
            if (isFinalizingAppClose()) return;
            event.preventDefault();
            requestAppClose();
          })
        )
        .then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch((err) => {
          console.warn('Failed to register Tauri close-requested guard:', err);
        });

      return () => {
        disposed = true;
        if (unlisten) unlisten();
        uninstallReloadGuard();
      };
    }, []);

    // 7. Focus the canvas currently being confirmed during the per-canvas save prompt
    const pendingCloseDocId =
      appClosePrompt.isOpen && appClosePrompt.step === 'per-canvas'
        ? appClosePrompt.pendingDocIds[appClosePrompt.currentIndex] ?? null
        : null;
    useEffect(() => {
      if (!pendingCloseDocId) return;
      onSelectDocument(pendingCloseDocId);
    }, [pendingCloseDocId, onSelectDocument]);

    // 8. Smart, action-gated artwork time tracking (never starts until genuine artwork action; adapts to drawing cadence)
    const isWorkspaceTimeTrackable = Boolean(
      activeDocumentId && appView === 'workspace' && !isLoadingFile
    );

    useEffect(() => {
      artworkTimeTracker.setActiveDocument(activeDocumentId, isWorkspaceTimeTrackable);
    }, [activeDocumentId, isWorkspaceTimeTrackable]);

    // Detect genuine layer structure/property edits on the active document (ignores doc switch / initial mount)
    const lastTrackedLayersRef = useRef<{ docId: string | null; layers: LayerItem[] }>({
      docId: null,
      layers,
    });
    useEffect(() => {
      if (!isWorkspaceTimeTrackable || !activeDocumentId) {
        lastTrackedLayersRef.current = { docId: activeDocumentId, layers };
        return;
      }
      const prev = lastTrackedLayersRef.current;
      if (prev.docId === activeDocumentId && hasMeaningfulLayerEdit(prev.layers, layers)) {
        artworkTimeTracker.recordArtworkAction(activeDocumentId);
      }
      lastTrackedLayersRef.current = { docId: activeDocumentId, layers };
    }, [activeDocumentId, isWorkspaceTimeTrackable, layers]);

    // Detect genuine native Rust canvas pixel/stroke mutations (strokes, undo/redo, paste, filters, tonal edits, fills)
    useEffect(() => {
      if (!isWorkspaceTimeTrackable || !activeDocumentId) return;
      return subscribeNativeStrokeCommitted((ev) => {
        if (!ev.docId || ev.docId === activeDocumentId) {
          artworkTimeTracker.recordArtworkAction(activeDocumentId);
        }
      });
    }, [activeDocumentId, isWorkspaceTimeTrackable]);

    useEffect(() => {
      if (!isWorkspaceTimeTrackable || typeof window === 'undefined' || typeof document === 'undefined') {
        return;
      }

      const isFocusedNow = () =>
        document.visibilityState === 'visible' &&
        (typeof document.hasFocus !== 'function' || document.hasFocus());

      artworkTimeTracker.setWindowFocused(isFocusedNow());

      let lastSupportReportAt = 0;
      let lastStylusReportAt = 0;

      const isInsideInfoPanel = (target: EventTarget | null): boolean => {
        if (!target || typeof Element === 'undefined' || !(target instanceof Element)) {
          return false;
        }
        return Boolean(target.closest('[data-testid="info-panel"]'));
      };

      // Supporting workspace interactions (zoom, shortcuts, tool/color clicks, active drags):
      // NEVER wake an idle timer; only sustain an already-active artwork session up to the safety cap.
      const handleSupportingEvent = (e: Event) => {
        if (isInsideInfoPanel(e.target)) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - lastSupportReportAt >= 350) {
          lastSupportReportAt = now;
          artworkTimeTracker.recordSupportingActivity();
        }
      };

      const handlePointerMove = (e: PointerEvent) => {
        // Hovering without holding a button never counts as activity
        if (e.buttons === 0 || isInsideInfoPanel(e.target)) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - lastSupportReportAt >= 350) {
          lastSupportReportAt = now;
          artworkTimeTracker.recordSupportingActivity();
        }
      };

      // Native WinTab / Windows Ink stylus pressure stream (bypasses DOM pointer events)
      const handleCanvasPointerStat = (e: Event) => {
        const detail = (e as CustomEvent<{ x: number | null; y: number | null; pressure: number }>)
          .detail;
        if (!detail || (detail.pressure ?? 0) <= 0) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - lastStylusReportAt >= 350) {
          lastStylusReportAt = now;
          artworkTimeTracker.recordArtworkAction();
        }
      };

      const handleBlur = () => {
        artworkTimeTracker.setWindowFocused(false);
      };

      const handleFocus = () => {
        artworkTimeTracker.setWindowFocused(document.visibilityState === 'visible');
      };

      const handleVisibilityChange = () => {
        artworkTimeTracker.setWindowFocused(isFocusedNow());
      };

      window.addEventListener('pointerdown', handleSupportingEvent, { passive: true });
      window.addEventListener('pointermove', handlePointerMove, { passive: true });
      window.addEventListener('wheel', handleSupportingEvent, { passive: true });
      window.addEventListener('keydown', handleSupportingEvent, { passive: true });
      window.addEventListener('canvas-pointer-stat', handleCanvasPointerStat);
      window.addEventListener('blur', handleBlur);
      window.addEventListener('focus', handleFocus);
      document.addEventListener('visibilitychange', handleVisibilityChange);

      return () => {
        artworkTimeTracker.flush();
        window.removeEventListener('pointerdown', handleSupportingEvent);
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('wheel', handleSupportingEvent);
        window.removeEventListener('keydown', handleSupportingEvent);
        window.removeEventListener('canvas-pointer-stat', handleCanvasPointerStat);
        window.removeEventListener('blur', handleBlur);
        window.removeEventListener('focus', handleFocus);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      };
    }, [isWorkspaceTimeTrackable]);

    return null;
  }
);

DocumentLifecycleManager.displayName = 'DocumentLifecycleManager';
