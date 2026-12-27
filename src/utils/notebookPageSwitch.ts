/**
 * TASK-214 (task 3) — notebook page switching orchestration.
 *
 * Switching a notebook page must:
 *   1. persist the OUTGOING page's engine state (serialize_ink bytes:
 *      dimensions + layers + PdfLinked meta) to per-page OPFS storage;
 *   2. restore the INCOMING page — either from its stored snapshot
 *      (`openNativeDocumentBytes` cleanly replaces the colliding docId) or,
 *      on first visit, by recreating a blank engine document at the page's
 *      own dimensions;
 *   3. bind the incoming page's locked PDF background (first visit only —
 *      a restored snapshot already carries the page's PdfLinked meta);
 *   4. advance `notebook.activePageIndex`.
 *
 * The React layer tree (hooks/layerManager/useNotebookPageSwitch) applies
 * the returned layers/dimensions to UI state. All engine/storage calls go
 * through injectable seams so the flow is unit-testable without a DOM,
 * OPFS, or the WASM engine. Invariant 1 is untouched: nothing here loads
 * pdfium.wasm or the pdf worker — the PdfLinked layer is metadata only;
 * the overlay uploads render tiles lazily.
 */
import type {
  CanvasColorMode,
  CanvasDimensions,
  CanvasTextureSettings,
  LayerItem,
  NotebookDocumentMeta,
} from '../types/editor';
import { createPdfLinkedLayer, selectNotebookPage } from './notebookModel';
import { webSerializeInk } from './wasmEngineClient';
import { webDocumentStorage } from './webStorage/webDocumentStorage';
import {
  addNativeLayer,
  closeNativeDocument,
  createNativeDocument,
  fromNativeLayerNodeMeta,
  openNativeDocumentBytes,
  setNativeActiveLayer,
  syncNativeLayers,
  type NativeDocumentMetaSnapshot,
  type NativeOpenDocumentResult,
} from './nativeEngineBridge';

export interface NotebookPageSwitchParams {
  docId: string;
  notebook: NotebookDocumentMeta;
  /** Target page index (0-based). Must differ from the CURRENT page index. */
  targetIndex: number;
  /**
   * Index of the page the ENGINE currently shows. Defaults to
   * `notebook.activePageIndex` — but callers whose meta update IS the switch
   * trigger (the layer-tree sync hook) must pass the last engine-side index
   * explicitly, otherwise target === current looks like a no-op.
   */
  currentIndex?: number;
  /** PDF source page count; `null` = no PDF source (blank pages only). */
  pdfPageCount: number | null;
  /** PDF source id (`NoteinkSourceMeta.id`) for the first-visit background. */
  pdfSourceId: string | null;
  // ---- first-visit blank-page recreation parameters ----
  documentName?: string;
  colorMode?: CanvasColorMode;
  backgroundHex?: string;
  canvasTexture?: CanvasTextureSettings | null;
  defaultToneFrequency?: number;
  // ---- injectable seams (defaults = real bridge/storage) ----
  serializeInk?: (docId: string) => Promise<Uint8Array | null>;
  writePageInk?: (docId: string, pageId: string, bytes: Uint8Array) => Promise<void>;
  readPageInk?: (docId: string, pageId: string) => Promise<Uint8Array | null>;
  openInkBytes?: (
    docId: string,
    fileName: string,
    bytes: Uint8Array
  ) => Promise<NativeOpenDocumentResult | null>;
  closeDocument?: (docId: string) => Promise<unknown>;
  createDocument?: (params: {
    docId: string;
    name: string;
    dimensions: CanvasDimensions;
    colorMode?: CanvasColorMode;
    backgroundHex?: string;
    canvasTexture?: CanvasTextureSettings | null;
    defaultToneFrequency?: number;
  }) => Promise<NativeDocumentMetaSnapshot | null>;
  addLayer?: (
    docId: string,
    layer: LayerItem,
    insertIndex: number,
    recordHistory: boolean
  ) => Promise<unknown>;
}

export interface NotebookPageSwitchResult {
  /** False = no-op (same/out-of-range index) or failure (`error` set). */
  switched: boolean;
  /** Notebook meta with `activePageIndex` advanced (only when switched). */
  notebook: NotebookDocumentMeta;
  /** UI layer list after the switch (engine snapshot or fresh blank page). */
  layers: LayerItem[];
  /** Incoming page's canvas dimensions. */
  dimensions: CanvasDimensions;
  activeLayerId: string | null;
  /** True = restored from a stored per-page snapshot; false = fresh blank. */
  restoredFromInk: boolean;
  error?: string;
}

/**
 * Blank-page layer pair matching the resetToNewCanvas convention — except
 * the working layer defaults to VECTOR for notebook pages (resolution-
 * independent strokes + vector eraser), mirroring the notebook branch of
 * resetToNewCanvas. The Background layer stays raster/locked in both.
 * Existing saved pages are unaffected: they restore from their ink snapshot
 * with the layer types they were saved with (backward compatible).
 */
function buildBlankPageLayers(
  docId: string,
  colorMode: CanvasColorMode,
  backgroundHex: string,
  defaultToneFrequency: number
): LayerItem[] {
  const topId = `layer-1-${docId}`;
  const bgId = `layer-bg-${docId}`;
  return [
    {
      id: topId,
      name: 'Vector Layer',
      type: 'vector',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: null,
      thumbnailUrl: '',
      toneFrequency: defaultToneFrequency,
      expressionColor:
        colorMode === 'monochrome'
          ? 'monochrome'
          : colorMode === 'grayscale'
            ? 'gray'
            : 'color',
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
      backgroundColor: backgroundHex,
      thumbnailUrl: '',
    },
  ];
}

function fail(
  notebook: NotebookDocumentMeta,
  dimensions: CanvasDimensions,
  error: string
): NotebookPageSwitchResult {
  return {
    switched: false,
    notebook,
    layers: [],
    dimensions,
    activeLayerId: null,
    restoredFromInk: false,
    error,
  };
}

export async function switchNotebookPage(
  params: NotebookPageSwitchParams
): Promise<NotebookPageSwitchResult> {
  const { docId, notebook, targetIndex } = params;
  const currentIndex = params.currentIndex ?? notebook.activePageIndex;
  const currentPage = notebook.pages[currentIndex];
  const targetPage = notebook.pages[targetIndex];

  const currentDims: CanvasDimensions = {
    width: currentPage?.dimensions.width ?? 0,
    height: currentPage?.dimensions.height ?? 0,
    dpi: currentPage?.dimensions.dpi,
  };

  if (
    !currentPage ||
    !targetPage ||
    !Number.isInteger(targetIndex) ||
    targetIndex === currentIndex
  ) {
    return {
      switched: false,
      notebook,
      layers: [],
      dimensions: currentDims,
      activeLayerId: null,
      restoredFromInk: false,
    };
  }

  // 1. Persist the outgoing page's engine state. A failure here aborts the
  //    switch — losing the outgoing page's ink is never acceptable.
  const serialize = params.serializeInk ?? webSerializeInk;
  const writeInk =
    params.writePageInk ??
    ((d: string, p: string, b: Uint8Array) => webDocumentStorage.writePageInk(d, p, b));
  let outgoingBytes: Uint8Array | null = null;
  try {
    outgoingBytes = await serialize(docId);
  } catch (err) {
    return fail(
      notebook,
      currentDims,
      `serialize outgoing page failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (outgoingBytes && outgoingBytes.byteLength > 0) {
    try {
      await writeInk(docId, currentPage.id, outgoingBytes);
    } catch (err) {
      return fail(
        notebook,
        currentDims,
        `persist outgoing page failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // 2. Restore the incoming page.
  const targetDims: CanvasDimensions = {
    width: targetPage.dimensions.width,
    height: targetPage.dimensions.height,
    dpi: targetPage.dimensions.dpi,
  };
  const readInk =
    params.readPageInk ??
    ((d: string, p: string) => webDocumentStorage.readPageInk(d, p));
  const openBytes =
    params.openInkBytes ??
    ((d: string, f: string, b: Uint8Array) => openNativeDocumentBytes(d, f, b));

  let layers: LayerItem[] | null = null;
  let dimensions = targetDims;
  let activeLayerId: string | null = null;
  let restoredFromInk = false;

  let savedInk: Uint8Array | null = null;
  try {
    savedInk = await readInk(docId, targetPage.id);
  } catch {
    savedInk = null; // unreadable snapshot → treat as first visit
  }
  if (savedInk && savedInk.byteLength > 0) {
    try {
      const openResult = await openBytes(docId, `${docId}.ink`, savedInk);
      if (openResult?.doc) {
        layers = openResult.doc.layers.map(fromNativeLayerNodeMeta);
        dimensions = openResult.doc.dimensions ?? targetDims;
        activeLayerId = openResult.doc.activeLayerId ?? null;
        restoredFromInk = true;
      }
    } catch {
      // Corrupt/unopenable snapshot → fall through to blank recreation.
      layers = null;
      restoredFromInk = false;
    }
  }

  if (!layers) {
    // First visit (or restore failure): recreate a blank engine document at
    // the incoming page's own dimensions. close() is idempotent for absent
    // documents; create() then owns the docId cleanly.
    const close = params.closeDocument ?? ((d: string) => closeNativeDocument(d));
    const create = params.createDocument ?? ((p: Parameters<NonNullable<NotebookPageSwitchParams['createDocument']>>[0]) => createNativeDocument(p));
    try {
      await close(docId);
      const snap = await create({
        docId,
        name: params.documentName ?? 'Untitled',
        dimensions: targetDims,
        colorMode: params.colorMode,
        backgroundHex: params.backgroundHex,
        canvasTexture: params.canvasTexture ?? null,
        defaultToneFrequency: params.defaultToneFrequency,
      });
      if (!snap) {
        return fail(notebook, targetDims, 'engine document creation failed');
      }
      layers = buildBlankPageLayers(
        docId,
        params.colorMode ?? 'color',
        params.backgroundHex ?? '#ffffff',
        params.defaultToneFrequency ?? 60
      );
      dimensions = targetDims;
      activeLayerId = `layer-1-${docId}`;
      // Bug #14: the engine creates the top working layer as RASTER, but
      // notebook pages default to VECTOR. Sync the JS layer type into Rust so
      // `.ink` serialization preserves it — otherwise round-tripping through
      // `.ink` reverts the vector layer to raster. Best-effort: the JS layer
      // state stays authoritative for the UI if the bridge is unavailable.
      try {
        await syncNativeLayers(docId, layers);
      } catch {
        // Ignore transient sync failures (JS state remains valid).
      }
    } catch (err) {
      return fail(
        notebook,
        targetDims,
        `recreate blank page failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // 3. Bind the incoming page's locked PDF background — first visit only.
  //    A restored snapshot already carries the page's PdfLinked meta
  //    (serialized while that page was active), so no rebind is needed.
  const hasPdfBg =
    params.pdfPageCount != null &&
    params.pdfSourceId != null &&
    targetIndex < params.pdfPageCount;
  if (!restoredFromInk && hasPdfBg) {
    try {
      const pdfLayer = createPdfLinkedLayer({
        sourceId: params.pdfSourceId as string,
        pageIndex: targetIndex,
        renderBg: 'opaque',
      });
      // Same stack convention as the new-canvas seed: layers array is
      // top-first, Background last — PDF sits above Background, below ink.
      const insertAt = Math.max(0, layers.length - 1);
      layers = [
        ...layers.slice(0, insertAt),
        pdfLayer,
        ...layers.slice(insertAt),
      ];
      const add =
        params.addLayer ??
        ((d: string, l: LayerItem, i: number, r: boolean) =>
          addNativeLayer(d, l, i, r));
      await add(docId, pdfLayer, insertAt, false);
      // Restore the working ink layer as active because native_engine_add_layer
      // hardcodes select_new = true in both ink-wasm and src-tauri.
      if (activeLayerId) {
        await setNativeActiveLayer(docId, activeLayerId);
      }
    } catch {
      // Non-fatal: the page works without its background binding; the
      // overlay/next switch can re-add it.
    }
  }

  // 4. Advance the notebook meta.
  const nextNotebook = selectNotebookPage(notebook, targetIndex);
  return {
    switched: true,
    notebook: nextNotebook,
    layers: layers ?? [],
    dimensions,
    activeLayerId,
    restoredFromInk,
  };
}