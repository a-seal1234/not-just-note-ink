/**
 * PR 6 — Decoupled `PdfLinked` GPU quad upload helpers.
 *
 * Uploads rendered PDF RGBA8 buffers directly into the engine's transient
 * per-layer quad slots (`base` full-page + `lod` viewport sub-rect), bypassing
 * `SparseLayerGrid` and the `Rgba16Float` tile pool completely.
 *
 * - Base uploads never resample to full canvas dimensions (zero extra CPU copy,
 *   bounded VRAM, fast page-1 load).
 * - Page switches clear any stale `lod` slot before replacing `base`.
 * - Invariant 1 is untouched: this module never imports `pdfium.wasm` or the
 *   PDF worker.
 */

import {
  clearNativeLayerQuad,
  isNativeCanvasActive,
  setNativeLayerQuad,
} from '../../utils/nativeEngineBridge';
import { isEngineBackendActive } from '../../utils/engineTransport';
import type { PdfRenderedTile, PdfRenderedViewportRect } from './types';

/** Document-space destination rect for an uploaded quad. */
export interface PdfUploadRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UploadPdfQuadResult {
  status: 'uploaded' | 'engine-inactive' | 'cancelled';
  rect?: PdfUploadRect;
}

export interface UploadPdfBaseQuadParams {
  docId: string;
  layerId: string;
  tile: Pick<PdfRenderedTile, 'width' | 'height' | 'rgba' | 'pageIndex'>;
  /** Document-space destination (full-page layers: `[0, 0, docW, docH]`). */
  target: PdfUploadRect;
  /** Clear any stale `lod` slot before/with uploading the new base page. */
  clearStaleLod?: boolean;
  isCancelled?: () => boolean;
}

export interface UploadPdfLodQuadParams {
  docId: string;
  layerId: string;
  rect: Pick<PdfRenderedViewportRect, 'width' | 'height' | 'rgba'>;
  /** Exact document-space sub-rect covered by `rect` (`[x, y, w, h]`). */
  docRect: [number, number, number, number];
  isCancelled?: () => boolean;
}

/** Bounded engine-ready wait: 20 × 250 ms = 5 s (engine spawn is usually < 2 s). */
const ENGINE_WAIT_MAX_MS = 5_000;
const ENGINE_WAIT_STEP_MS = 250;

/**
 * Serialize per-layer quad mutations so a page switch, LOD upload, and LOD
 * clear can never interleave out of order.
 */
const layerQuadChains = new Map<string, Promise<unknown>>();

function enqueueLayerQuadOp<T>(layerId: string, fn: () => Promise<T>): Promise<T> {
  const prev = layerQuadChains.get(layerId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  layerQuadChains.set(
    layerId,
    next.then(
      () => undefined,
      () => undefined
    )
  );
  return next;
}

async function waitForEngineReady(isCancelled?: () => boolean): Promise<'ready' | 'inactive' | 'cancelled'> {
  if (isCancelled?.()) return 'cancelled';
  let waited = 0;
  while ((!isEngineBackendActive() || !isNativeCanvasActive()) && waited < ENGINE_WAIT_MAX_MS) {
    await new Promise((r) => setTimeout(r, ENGINE_WAIT_STEP_MS));
    waited += ENGINE_WAIT_STEP_MS;
    if (isCancelled?.()) return 'cancelled';
  }
  return isEngineBackendActive() && isNativeCanvasActive() ? 'ready' : 'inactive';
}

function isTransientMissingTargetError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('Document not found') || msg.includes('Layer not found');
}

/** Upload a low-resolution full-page render into the layer's `base` quad slot. */
export function uploadPdfBaseQuadToEngine(
  params: UploadPdfBaseQuadParams
): Promise<UploadPdfQuadResult> {
  return enqueueLayerQuadOp(params.layerId, async () => {
    const ready = await waitForEngineReady(params.isCancelled);
    if (ready === 'cancelled') return { status: 'cancelled' };
    if (ready === 'inactive') return { status: 'engine-inactive' };

    const docRect: [number, number, number, number] = [
      params.target.x,
      params.target.y,
      Math.max(1, params.target.width),
      Math.max(1, params.target.height),
    ];

    // Bounded retry for cold-open races where `doc` or the seeded `PdfLinked`
    // layer is still finishing registration in Rust right after worker render.
    let waited = 0;
    for (;;) {
      try {
        if (params.clearStaleLod) {
          await clearNativeLayerQuad({
            docId: params.docId,
            layerId: params.layerId,
            slot: 'lod',
          });
          if (params.isCancelled?.()) return { status: 'cancelled' };
        }

        await setNativeLayerQuad({
          docId: params.docId,
          layerId: params.layerId,
          slot: 'base',
          docRect,
          width: params.tile.width,
          height: params.tile.height,
          bytes: params.tile.rgba,
        });
        break;
      } catch (err) {
        if (isTransientMissingTargetError(err) && waited < ENGINE_WAIT_MAX_MS) {
          await new Promise((r) => setTimeout(r, ENGINE_WAIT_STEP_MS));
          waited += ENGINE_WAIT_STEP_MS;
          if (params.isCancelled?.()) return { status: 'cancelled' };
          continue;
        }
        throw err;
      }
    }

    return {
      status: 'uploaded',
      rect: {
        x: docRect[0],
        y: docRect[1],
        width: docRect[2],
        height: docRect[3],
      },
    };
  });
}

/** Upload a high-resolution viewport sub-rect render into the layer's `lod` quad slot. */
export function uploadPdfLodQuadToEngine(
  params: UploadPdfLodQuadParams
): Promise<UploadPdfQuadResult> {
  return enqueueLayerQuadOp(params.layerId, async () => {
    if (params.isCancelled?.()) return { status: 'cancelled' };
    if (!isEngineBackendActive()) return { status: 'engine-inactive' };

    await setNativeLayerQuad({
      docId: params.docId,
      layerId: params.layerId,
      slot: 'lod',
      docRect: params.docRect,
      width: params.rect.width,
      height: params.rect.height,
      bytes: params.rect.rgba,
    });

    return {
      status: 'uploaded',
      rect: {
        x: params.docRect[0],
        y: params.docRect[1],
        width: params.docRect[2],
        height: params.docRect[3],
      },
    };
  });
}

/** Clear one slot (`'base' | 'lod'`) or both slots (`null`/`undefined`) for a layer. */
export function clearPdfQuadSlot(
  docId: string,
  layerId: string,
  slot: 'base' | 'lod' | null = 'lod'
): Promise<void> {
  return enqueueLayerQuadOp(layerId, async () => {
    if (!isEngineBackendActive()) return;
    await clearNativeLayerQuad({ docId, layerId, slot });
  });
}

/**
 * Resample a tile's tightly-packed RGBA bytes to `(width, height)` via canvas
 * 2D smooth scaling (kept exported for legacy helpers & unit tests).
 */
export function resampleTileToRgba(
  tile: Pick<PdfRenderedTile, 'width' | 'height' | 'rgba'>,
  width: number,
  height: number
): Uint8Array | null {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));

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
