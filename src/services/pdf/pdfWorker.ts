/**
 * Dedicated Web Worker for PDFium WASM parsing, page rendering, and text
 * extraction. Keeps heavy PDF operations completely off the main thread.
 */

import { PdfiumRenderBackend } from './pdfiumBackend';
import type { PdfRenderBackend, PdfWorkerRequest, PdfWorkerResponse } from './types';

const backend: PdfRenderBackend = new PdfiumRenderBackend();

interface WorkerScopeLike {
  postMessage: (message: PdfWorkerResponse, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<PdfWorkerRequest>) => void) | null;
}

const workerScope = self as unknown as WorkerScopeLike;

async function handleRequest(msg: PdfWorkerRequest): Promise<{
  response: PdfWorkerResponse;
  transfer?: Transferable[];
}> {
  switch (msg.type) {
    case 'init': {
      await backend.init(msg.wasmUrl);
      return { response: { id: msg.id, ok: true, type: 'init' } };
    }
    case 'loadDocument': {
      const result = await backend.loadDocument(msg.sourceId, new Uint8Array(msg.bytes));
      return {
        response: { id: msg.id, ok: true, type: 'loadDocument', pageCount: result.pageCount },
      };
    }
    case 'getPageSize': {
      const size = await backend.getPageSize(msg.sourceId, msg.pageIndex);
      return {
        response: {
          id: msg.id,
          ok: true,
          type: 'getPageSize',
          widthPt: size.widthPt,
          heightPt: size.heightPt,
        },
      };
    }
    case 'renderPage': {
      const tile = await backend.renderPage(msg.request);
      const buffer = tile.rgba.buffer as ArrayBuffer;
      return {
        response: {
          id: msg.id,
          ok: true,
          type: 'renderPage',
          tile: {
            sourceId: tile.sourceId,
            pageIndex: tile.pageIndex,
            cropRect: tile.cropRect,
            zoomTier: tile.zoomTier,
            renderBg: tile.renderBg,
            width: tile.width,
            height: tile.height,
            pageWidthPt: tile.pageWidthPt,
            pageHeightPt: tile.pageHeightPt,
            rgba: buffer,
          },
        },
        transfer: [buffer],
      };
    }
    case 'renderViewportRect': {
      const rect = await backend.renderViewportRect(msg.request);
      const buffer = rect.rgba.buffer as ArrayBuffer;
      return {
        response: {
          id: msg.id,
          ok: true,
          type: 'renderViewportRect',
          rect: {
            sourceId: rect.sourceId,
            pageIndex: rect.pageIndex,
            rectPt: rect.rectPt,
            renderBg: rect.renderBg,
            width: rect.width,
            height: rect.height,
            pageWidthPt: rect.pageWidthPt,
            pageHeightPt: rect.pageHeightPt,
            rgba: buffer,
          },
        },
        transfer: [buffer],
      };
    }
    case 'extractTextSpans': {
      const spans = await backend.extractTextSpans(msg.sourceId, msg.pageIndex);
      return {
        response: { id: msg.id, ok: true, type: 'extractTextSpans', spans },
      };
    }
    case 'unloadDocument': {
      backend.unloadDocument(msg.sourceId);
      return { response: { id: msg.id, ok: true, type: 'unloadDocument' } };
    }
    case 'dispose': {
      backend.dispose();
      return { response: { id: msg.id, ok: true, type: 'dispose' } };
    }
  }
}

workerScope.onmessage = (event: MessageEvent<PdfWorkerRequest>) => {
  const msg = event.data;
  void handleRequest(msg)
    .then(({ response, transfer }) => {
      workerScope.postMessage(response, transfer ?? []);
    })
    .catch((err: unknown) => {
      const error = err instanceof Error ? err.message : String(err);
      workerScope.postMessage({ id: msg.id, ok: false, error });
    });
};
