/**
 * PR 6 — Decoupled `PdfLinked` GPU quad upload contract.
 *
 * Pins the contract between the lazy pdfium worker and the engine's transient
 * `base`/`lod` quad slots:
 * - Zero resampling copy on `base` upload (low-res ~108 DPI texture placed over `[0,0,docW,docH]`).
 * - Stale `lod` slot cleared on page switch before replacing `base`.
 * - Exact `docRect` forwarded for `lod` viewport sub-rects.
 * - Bounded engine-ready wait & per-layer serialization.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPdfQuadSlot,
  resampleTileToRgba,
  uploadPdfBaseQuadToEngine,
  uploadPdfLodQuadToEngine,
} from '../pdfEngineUpload';
import { clearNativeLayerQuad, setNativeLayerQuad } from '../../../utils/nativeEngineBridge';
import { isEngineBackendActive } from '../../../utils/engineTransport';
import type { PdfRenderedTile } from '../types';

vi.mock('../../../utils/nativeEngineBridge', () => ({
  isNativeCanvasActive: vi.fn(() => true),
  setNativeLayerQuad: vi.fn(async () => null),
  clearNativeLayerQuad: vi.fn(async () => null),
}));
vi.mock('../../../utils/engineTransport', () => ({
  isEngineBackendActive: vi.fn(() => true),
}));

function makeTile(overrides: Partial<PdfRenderedTile> = {}): PdfRenderedTile {
  return {
    sourceId: 'src-1',
    pageIndex: 0,
    cropRect: null,
    zoomTier: 1,
    renderBg: 'opaque',
    width: 893,
    height: 1263,
    pageWidthPt: 595,
    pageHeightPt: 842,
    rgba: new Uint8Array(893 * 1263 * 4),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isEngineBackendActive).mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('uploadPdfBaseQuadToEngine', () => {
  it('uploads base render directly into slot="base" without resampling to full canvas dims', async () => {
    const tile = makeTile({ width: 893, height: 1263 });
    const result = await uploadPdfBaseQuadToEngine({
      docId: 'doc-1',
      layerId: 'pdf-layer-1',
      tile,
      target: { x: 0, y: 0, width: 2480, height: 3508 },
    });

    expect(result).toEqual({ status: 'uploaded', rect: { x: 0, y: 0, width: 2480, height: 3508 } });
    expect(vi.mocked(clearNativeLayerQuad)).not.toHaveBeenCalled();
    expect(vi.mocked(setNativeLayerQuad)).toHaveBeenCalledTimes(1);
    const params = vi.mocked(setNativeLayerQuad).mock.calls[0][0];
    expect(params.slot).toBe('base');
    expect(params.docRect).toEqual([0, 0, 2480, 3508]);
    // Native low-res texture dimensions preserved verbatim (zero CPU upscale copy!).
    expect(params.width).toBe(893);
    expect(params.height).toBe(1263);
    expect(params.bytes).toBe(tile.rgba);
  });

  it('clears stale lod slot before uploading new base page when clearStaleLod=true', async () => {
    const order: string[] = [];
    vi.mocked(clearNativeLayerQuad).mockImplementation(async (p) => {
      order.push(`clear:${p.slot}`);
      return undefined as unknown as void;
    });
    vi.mocked(setNativeLayerQuad).mockImplementation(async (p) => {
      order.push(`set:${p.slot}`);
      return null;
    });

    await uploadPdfBaseQuadToEngine({
      docId: 'doc-1',
      layerId: 'pdf-layer-switch',
      tile: makeTile({ pageIndex: 1 }),
      target: { x: 0, y: 0, width: 2480, height: 3508 },
      clearStaleLod: true,
    });

    expect(order).toEqual(['clear:lod', 'set:base']);
  });

  it('aborts immediately when cancelled before starting', async () => {
    const result = await uploadPdfBaseQuadToEngine({
      docId: 'doc-1',
      layerId: 'pdf-layer-cancel',
      tile: makeTile(),
      target: { x: 0, y: 0, width: 893, height: 1263 },
      isCancelled: () => true,
    });
    expect(result.status).toBe('cancelled');
    expect(vi.mocked(setNativeLayerQuad)).not.toHaveBeenCalled();
  });

  it('waits a bounded time for the engine backend, then reports engine-inactive', async () => {
    vi.useFakeTimers();
    vi.mocked(isEngineBackendActive).mockReturnValue(false);
    const pending = uploadPdfBaseQuadToEngine({
      docId: 'doc-1',
      layerId: 'pdf-layer-inactive',
      tile: makeTile(),
      target: { x: 0, y: 0, width: 893, height: 1263 },
    });
    await vi.advanceTimersByTimeAsync(5_100);
    const result = await pending;
    expect(result.status).toBe('engine-inactive');
    expect(vi.mocked(setNativeLayerQuad)).not.toHaveBeenCalled();
  });

  it('serializes concurrent base/lod/clear ops per layer', async () => {
    const order: string[] = [];
    vi.mocked(setNativeLayerQuad).mockImplementation(async (p) => {
      order.push(`start:${p.slot}`);
      await new Promise((r) => setTimeout(r, 20));
      order.push(`end:${p.slot}`);
      return null;
    });
    vi.mocked(clearNativeLayerQuad).mockImplementation(async (p) => {
      order.push(`clear:${p.slot}`);
      return undefined as unknown as void;
    });

    const layerId = 'pdf-layer-serial';
    const p1 = uploadPdfBaseQuadToEngine({
      docId: 'doc-1',
      layerId,
      tile: makeTile(),
      target: { x: 0, y: 0, width: 893, height: 1263 },
    });
    const p2 = uploadPdfLodQuadToEngine({
      docId: 'doc-1',
      layerId,
      rect: { width: 512, height: 512, rgba: new Uint8Array(4) },
      docRect: [100, 100, 200, 200],
    });
    const p3 = clearPdfQuadSlot('doc-1', layerId, 'lod');
    await Promise.all([p1, p2, p3]);
    expect(order).toEqual(['start:base', 'end:base', 'start:lod', 'end:lod', 'clear:lod']);
  });
});

describe('resampleTileToRgba', () => {
  it('takes the 1:1 fast path and returns tile.rgba directly without creating a <canvas>', () => {
    const tile = makeTile({ width: 100, height: 100, rgba: new Uint8Array(100 * 100 * 4) });
    const createElement = vi.fn();
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { createElement };
    try {
      const out = resampleTileToRgba(tile, 100, 100);
      expect(out).toBe(tile.rgba);
      expect(createElement).not.toHaveBeenCalled();
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('returns null when resampling is needed without a DOM', () => {
    expect(resampleTileToRgba(makeTile({ width: 100, height: 100, rgba: new Uint8Array(100 * 100 * 4) }), 200, 200)).toBeNull();
  });
});
