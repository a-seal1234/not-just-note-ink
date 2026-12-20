/**
 * TASK-214 follow-up (task 2) — engine PDF upload.
 *
 * Resamples a rendered PDF tile (RGBA from the lazy pdfium worker) to the
 * page's document-space rect and ingests it into the engine's `PdfLinked`
 * layer as transient render tiles. The engine compositor then draws the PDF
 * 1:1 full-bleed UNDER the ink layers — replacing the old opaque DOM
 * `<canvas>` overlay that floated above the WebGPU canvas and occluded
 * strokes (the solid-white box bug).
 *
 * Kept out of the React component so the geometry/serialization contract is
 * unit-testable with injected seams. Invariant 1 is untouched: this module
 * never touches `pdfium.wasm` or the PDF worker — it only consumes tiles the
 * worker already produced.
 */

import { clearNativeLayer, ingestNativeDirtyRect } from '../../utils/nativeEngineBridge';
import { isEngineBackendActive } from '../../utils/engineTransport';
import type { PdfRenderedTile } from './types';

/** Document-space destination rect for an uploaded tile. */
export interface PdfUploadRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UploadPdfTileParams {
  docId: string;
  layerId: string;
  tile: PdfRenderedTile;
  /** Document-space destination (full-page layers: [0, 0, pageWpx, pageHpx]). */
  target: PdfUploadRect;
  /** Last successfully uploaded rect for this layer (stale-clear decision). */
  previous: PdfUploadRect | null;
  /** Called after each await; when true the upload aborts (effect cleaned up). */
  isCancelled?: () => boolean;
  /**
   * Test seam (repo convention: injected `client` in PdfLinkedOverlay):
   * override the RGBA resampler. Defaults to the canvas-2D path.
   */
  resample?: (
    tile: Pick<PdfRenderedTile, 'width' | 'height' | 'rgba'>,
    width: number,
    height: number
  ) => Uint8Array | null;
}

export type UploadPdfTileResult =
  | { status: 'uploaded'; rect: PdfUploadRect }
  /** No canvas/2D-context support (jsdom unit tests) — tile rendered, nothing to upload. */
  | { status: 'skipped-no-canvas' }
  /** Engine backend never came up within the bounded wait. */
  | { status: 'engine-inactive' }
  /** Effect was cleaned up mid-upload (zoom tier change / unmount). */
  | { status: 'cancelled' };

/** Bounded engine-ready wait: 20 × 250 ms = 5 s (engine spawn is usually < 2 s). */
const ENGINE_WAIT_MAX_MS = 5_000;
const ENGINE_WAIT_STEP_MS = 250;

/**
 * Serialize per-layer uploads so a zoom-tier re-upload can never interleave
 * with an older tile's ingest — the last writer wins deterministically.
 */
const layerUploadChains = new Map<string, Promise<unknown>>();

export function uploadPdfTileToEngine(params: UploadPdfTileParams): Promise<UploadPdfTileResult> {
  const prev = layerUploadChains.get(params.layerId) ?? Promise.resolve();
  const next = prev.then(
    () => runUpload(params),
    () => runUpload(params)
  );
  // Keep the chain alive even on failure; the entry is replaced by each call.
  layerUploadChains.set(
    params.layerId,
    next.then(
      () => undefined,
      () => undefined
    )
  );
  return next;
}

async function runUpload(params: UploadPdfTileParams): Promise<UploadPdfTileResult> {
  const { docId, layerId, tile, target, previous, isCancelled } = params;
  const tx = Math.round(target.x);
  const ty = Math.round(target.y);
  const tw = Math.max(1, Math.round(target.width));
  const th = Math.max(1, Math.round(target.height));

  if (isCancelled?.()) return { status: 'cancelled' };

  const bytes = (params.resample ?? resampleTileToRgba)(tile, tw, th);
  if (!bytes) return { status: 'skipped-no-canvas' };

  // Stale-clear: a previous upload at a different rect (canvas dimensions
  // change / page switch) would leave orphan tiles behind — clear the layer
  // first. Same-rect re-uploads (zoom tier change) simply overwrite.
  if (
    previous &&
    (previous.x !== tx || previous.y !== ty || previous.width !== tw || previous.height !== th)
  ) {
    await clearNativeLayer(docId, layerId, false);
    if (isCancelled?.()) return { status: 'cancelled' };
  }

  // Bounded wait for the engine backend — a tile can resolve before the wasm
  // engine finishes spawning. Never blocks drawing: this runs off the pointer
  // path and the retry loop is bounded.
  let waited = 0;
  while (!isEngineBackendActive() && waited < ENGINE_WAIT_MAX_MS) {
    await new Promise((r) => setTimeout(r, ENGINE_WAIT_STEP_MS));
    waited += ENGINE_WAIT_STEP_MS;
    if (isCancelled?.()) return { status: 'cancelled' };
  }
  if (!isEngineBackendActive()) return { status: 'engine-inactive' };

  await ingestNativeDirtyRect({
    docId,
    layerId,
    x: tx,
    y: ty,
    width: tw,
    height: th,
    bytes,
    // PDF tiles are a transient render cache, not user history — undo must
    // never step through PDF re-uploads.
    recordHistory: false,
    actionType: 'raster',
    label: `PDF Page ${tile.pageIndex + 1}`,
  });

  return { status: 'uploaded', rect: { x: tx, y: ty, width: tw, height: th } };
}

/**
 * Resample a tile's tightly-packed RGBA bytes to (width, height) via canvas
 * 2D smooth scaling. Returns null when no canvas/2D context is available
 * (jsdom unit tests) — callers treat that as "nothing to upload".
 */
export function resampleTileToRgba(
  tile: Pick<PdfRenderedTile, 'width' | 'height' | 'rgba'>,
  width: number,
  height: number
): Uint8Array | null {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));

  // 1:1 (tier-1 render on a page-sized canvas): zero-copy pass-through before
  // touching the DOM or allocating an offscreen <canvas>.
  if (tile.width === w && tile.height === h) {
    return tile.rgba;
  }

  if (typeof document === 'undefined' || typeof ImageData === 'undefined') return null;

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = tile.width;
  srcCanvas.height = tile.height;
  const srcCtx = srcCanvas.getContext('2d');
  if (!srcCtx) return null;
  srcCtx.putImageData(new ImageData(new Uint8ClampedArray(tile.rgba), tile.width, tile.height), 0, 0);

  const dstCanvas = document.createElement('canvas');
  dstCanvas.width = w;
  dstCanvas.height = h;
  const dstCtx = dstCanvas.getContext('2d');
  if (!dstCtx) return null;
  dstCtx.imageSmoothingEnabled = true;
  dstCtx.imageSmoothingQuality = 'high';
  dstCtx.drawImage(srcCanvas, 0, 0, w, h);
  const img = dstCtx.getImageData(0, 0, w, h);
  return new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
}