/**
 * INK-NB-VEC — Hybrid PDF export orchestration (UI half).
 *
 * Thin, testable seam between AppShell and `services/hybridPdfExport.ts`. The
 * export service and pdf-lib are loaded via a DYNAMIC import at export time so
 * they stay a lazy chunk and never land in `main-*.js` (Invariant 1). The
 * single-page Canvas mode (`doc.notebook == null`) never reaches this module —
 * the caller only invokes it for notebook documents.
 */

import { buildNotebookExportLayersByPage } from './notebookModel';
import { createNotebookInkCapture } from './notebookInkCapture';
import type { NotebookInkRasterBackend, RasterCaptureLimitation } from './notebookInkCapture';
import type { LayerItem, NotebookDocumentMeta } from '../types/editor';

export interface NotebookHybridExportRunnerInput {
  docId: string;
  notebook: NotebookDocumentMeta;
  /** Live layer state for the active page. */
  layers: ReadonlyArray<LayerItem>;
  /** Resolves ingested source PDF bytes by sourceId. */
  readSourceBytes: (sourceId: string) => Promise<Uint8Array | null>;
  /** Resolves a page's persisted .ink snapshot by pageId. */
  readPageInk: (docId: string, pageId: string) => Promise<Uint8Array | null>;
  /** Cancellation signal (the export service checks it between pages). */
  signal: AbortSignal;
  /** Progress callback (done is 1-based, fired after each page). */
  onProgress?: (done: number, total: number) => void;
  /** Optional raster-capture backend (web default: none → graceful degradation). */
  captureRasterBackend?: NotebookInkRasterBackend | null;
}

export interface NotebookHybridExportRunnerResult {
  bytes: Uint8Array;
  pageCount: number;
  fallbackPageIndices: number[];
  /** Pages whose raster ink could not be captured (web limitations). */
  rasterLimitations: ReadonlyArray<RasterCaptureLimitation>;
}

export async function runNotebookHybridPdfExport(
  input: NotebookHybridExportRunnerInput
): Promise<NotebookHybridExportRunnerResult> {
  const { docId, notebook, layers, readSourceBytes, readPageInk, signal, onProgress } = input;

  // Invariant 1: the export service + pdf-lib load as a lazy chunk at export
  // time — never a static import in the main bundle.
  const { createOpfsPdfSourceProvider, exportNotebookHybridPdf } = await import(
    '../services/hybridPdfExport'
  );

  const layersByPage = buildNotebookExportLayersByPage(notebook, layers);
  const capture = createNotebookInkCapture({
    docId,
    notebook,
    getActiveLayers: () => layers,
    layersByPage,
    readSourceBytes,
    readPageInk,
    captureRasterBackend: input.captureRasterBackend ?? null,
  });

  const result = await exportNotebookHybridPdf(
    notebook,
    layersByPage,
    {
      sourceProvider: createOpfsPdfSourceProvider(readSourceBytes),
      capturePageInkRaster: capture.capturePageInkRaster,
      computePageStrokeOverlay: capture.computePageStrokeOverlay,
    },
    {
      inkOcg: true,
      abortSignal: signal,
      onProgress,
    }
  );

  return {
    bytes: result.bytes,
    pageCount: result.pageCount,
    fallbackPageIndices: result.fallbackPageIndices,
    rasterLimitations: capture.getCaptureLimitations(),
  };
}