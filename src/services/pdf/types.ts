/**
 * Shared types for the dedicated PDFium WASM Web Worker renderer and
 * interactive Transparent Text Layer.
 *
 * TASK-214: Keeps all PDF parsing, rendering, and text extraction off the
 * main thread so the 6ms ink input budget is never impacted.
 */

import type { PdfLinkedRenderBg } from '../../types/editor';

/** `[x, y, w, h]` in PDF points (origin = top-left of the uncropped page). */
export type PdfRect = [number, number, number, number];

/**
 * Extracted text run matching the reserved `text_spans` contract:
 *   `{ text, rect: [x, y, w, h], pageIndex }`
 */
export interface PdfTextSpan {
  text: string;
  /** Bounding box `[x, y, w, h]` in PDF points (top-left origin). */
  rect: PdfRect;
  /** 0-based PDF page index. */
  pageIndex: number;
}

/** Visual parameters uniquely identifying a rendered PDF tile. */
export interface PdfRenderRequest {
  sourceId: string;
  pageIndex: number;
  cropRect: PdfRect | null;
  zoomTier: number;
  renderBg: PdfLinkedRenderBg;
}

/** Rendered RGBA tile output produced by the PDF worker backend. */
export interface PdfRenderedTile {
  sourceId: string;
  pageIndex: number;
  cropRect: PdfRect | null;
  zoomTier: number;
  renderBg: PdfLinkedRenderBg;
  width: number;
  height: number;
  /** Uncropped page width in PDF points. */
  pageWidthPt: number;
  /** Uncropped page height in PDF points. */
  pageHeightPt: number;
  /** Tightly packed RGBA bytes (`width * height * 4`). */
  rgba: Uint8Array;
}

/** Parameters for rendering an arbitrary PDF-point sub-rect at physical pixel resolution. */
export interface PdfViewportRectRequest {
  sourceId: string;
  pageIndex: number;
  /** Sub-rect `[x, y, w, h]` in displayed PDF points (top-left origin). */
  rectPt: PdfRect;
  /** Target physical pixel width (clamped to `<= PDF_MAX_LOD_DIMENSION`). */
  pixelWidth: number;
  /** Target physical pixel height (clamped to `<= PDF_MAX_LOD_DIMENSION`). */
  pixelHeight: number;
  renderBg: PdfLinkedRenderBg;
}

/** Rendered RGBA bitmap covering a specific displayed PDF-point sub-rect. */
export interface PdfRenderedViewportRect {
  sourceId: string;
  pageIndex: number;
  /** Clamped displayed PDF-point sub-rect actually rendered (top-left origin). */
  rectPt: PdfRect;
  renderBg: PdfLinkedRenderBg;
  width: number;
  height: number;
  pageWidthPt: number;
  pageHeightPt: number;
  /** Tightly packed RGBA bytes (`width * height * 4`). */
  rgba: Uint8Array;
}

/**
 * Pluggable PDF rendering backend interface.
 * Isolates PDFium WASM from worker RPC and client caching so tests can
 * substitute lightweight fakes without loading WASM.
 */
export interface PdfRenderBackend {
  init(wasmUrl?: string): Promise<void>;
  loadDocument(sourceId: string, bytes: Uint8Array): Promise<{ pageCount: number }>;
  hasDocument(sourceId: string): boolean;
  getPageSize(sourceId: string, pageIndex: number): Promise<{ widthPt: number; heightPt: number }>;
  renderPage(request: PdfRenderRequest): Promise<PdfRenderedTile>;
  renderViewportRect(request: PdfViewportRectRequest): Promise<PdfRenderedViewportRect>;
  extractTextSpans(sourceId: string, pageIndex: number): Promise<PdfTextSpan[]>;
  unloadDocument(sourceId: string): void;
  dispose(): void;
}

/** Messages sent from the main thread to `pdfWorker.ts`. */
export type PdfWorkerRequest =
  | { id: number; type: 'init'; wasmUrl?: string }
  | { id: number; type: 'loadDocument'; sourceId: string; bytes: ArrayBuffer }
  | { id: number; type: 'getPageSize'; sourceId: string; pageIndex: number }
  | { id: number; type: 'renderPage'; request: PdfRenderRequest }
  | { id: number; type: 'renderViewportRect'; request: PdfViewportRectRequest }
  | { id: number; type: 'extractTextSpans'; sourceId: string; pageIndex: number }
  | { id: number; type: 'unloadDocument'; sourceId: string }
  | { id: number; type: 'dispose' };

/** Messages sent back from `pdfWorker.ts` to the main thread. */
export type PdfWorkerResponse =
  | { id: number; ok: true; type: 'init' }
  | { id: number; ok: true; type: 'loadDocument'; pageCount: number }
  | { id: number; ok: true; type: 'getPageSize'; widthPt: number; heightPt: number }
  | {
      id: number;
      ok: true;
      type: 'renderPage';
      tile: Omit<PdfRenderedTile, 'rgba'> & { rgba: ArrayBuffer };
    }
  | {
      id: number;
      ok: true;
      type: 'renderViewportRect';
      rect: Omit<PdfRenderedViewportRect, 'rgba'> & { rgba: ArrayBuffer };
    }
  | { id: number; ok: true; type: 'extractTextSpans'; spans: PdfTextSpan[] }
  | { id: number; ok: true; type: 'unloadDocument' }
  | { id: number; ok: true; type: 'dispose' }
  | { id: number; ok: false; error: string };
