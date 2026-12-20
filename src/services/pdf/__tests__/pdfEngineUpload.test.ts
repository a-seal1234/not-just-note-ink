/**
 * TASK-214 follow-up (task 2) — engine PDF upload contract.
 *
 * Pins the geometry/serialization seam between the lazy pdfium worker tiles
 * and the engine's PdfLinked render-tile ingest: destination rect, stale
 * clear on dimension change, recordHistory=false (PDF re-uploads must never
 * pollute undo), bounded engine-ready wait, and per-layer upload
 * serialization. The bridge + transport are mocked; the resampler is
 * injected via the `resample` test seam (node-only vitest environment).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  uploadPdfTileToEngine,
  resampleTileToRgba,
  type UploadPdfTileParams,
} from '../pdfEngineUpload';
import { clearNativeLayer, ingestNativeDirtyRect } from '../../../utils/nativeEngineBridge';
import { isEngineBackendActive } from '../../../utils/engineTransport';
import type { PdfRenderedTile } from '../types';

vi.mock('../../../utils/nativeEngineBridge', () => ({
  clearNativeLayer: vi.fn(async () => null),
  ingestNativeDirtyRect: vi.fn(async () => null),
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
    width: 100,
    height: 100,
    pageWidthPt: 100,
    pageHeightPt: 100,
    rgba: new Uint8Array(100 * 100 * 4),
    ...overrides,
  };
}

const fakeResample =
  (bytes: Uint8Array | null) =>
  (_tile: Pick<PdfRenderedTile, 'width' | 'height' | 'rgba'>, _w: number, _h: number) =>
    bytes;

function baseParams(overrides: Partial<UploadPdfTileParams> = {}): UploadPdfTileParams {
  return {
    docId: 'doc-1',
    layerId: 'pdf-layer-1',
    tile: makeTile(),
    target: { x: 0, y: 0, width: 893, height: 1263 },
    previous: null,
    resample: fakeResample(new Uint8Array(893 * 1263 * 4)),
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

describe('uploadPdfTileToEngine', () => {
  it('ingests the resampled tile at the target rect with recordHistory=false', async () => {
    const result = await uploadPdfTileToEngine(baseParams());
    expect(result).toEqual({ status: 'uploaded', rect: { x: 0, y: 0, width: 893, height: 1263 } });
    expect(vi.mocked(ingestNativeDirtyRect)).toHaveBeenCalledTimes(1);
    const params = vi.mocked(ingestNativeDirtyRect).mock.calls[0][0];
    expect(params.docId).toBe('doc-1');
    expect(params.layerId).toBe('pdf-layer-1');
    expect(params.x).toBe(0);
    expect(params.y).toBe(0);
    expect(params.width).toBe(893);
    expect(params.height).toBe(1263);
    // PDF tiles are a transient render cache — undo must never step through them.
    expect(params.recordHistory).toBe(false);
    expect(params.label).toBe('PDF Page 1');
    expect(params.bytes).toBeInstanceOf(Uint8Array);
    // No stale clear on the first upload.
    expect(vi.mocked(clearNativeLayer)).not.toHaveBeenCalled();
  });

  it('clears stale tiles when the previous rect differs (dimension change / page switch)', async () => {
    await uploadPdfTileToEngine(
      baseParams({
        layerId: 'pdf-layer-stale',
        previous: { x: 0, y: 0, width: 1920, height: 1080 },
      })
    );
    expect(vi.mocked(clearNativeLayer)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(clearNativeLayer)).toHaveBeenCalledWith('doc-1', 'pdf-layer-stale', false);
    expect(vi.mocked(ingestNativeDirtyRect)).toHaveBeenCalledTimes(1);
  });

  it('overwrites in place when the rect is unchanged (zoom-tier re-upload)', async () => {
    await uploadPdfTileToEngine(
      baseParams({
        layerId: 'pdf-layer-same',
        previous: { x: 0, y: 0, width: 893, height: 1263 },
      })
    );
    expect(vi.mocked(clearNativeLayer)).not.toHaveBeenCalled();
    expect(vi.mocked(ingestNativeDirtyRect)).toHaveBeenCalledTimes(1);
  });

  it('aborts immediately when cancelled before starting', async () => {
    const result = await uploadPdfTileToEngine(
      baseParams({ layerId: 'pdf-layer-cancel', isCancelled: () => true })
    );
    expect(result.status).toBe('cancelled');
    expect(vi.mocked(ingestNativeDirtyRect)).not.toHaveBeenCalled();
  });

  it('skips silently when no resampler output is available (no canvas support)', async () => {
    const result = await uploadPdfTileToEngine(
      baseParams({ layerId: 'pdf-layer-nocanvas', resample: fakeResample(null) })
    );
    expect(result.status).toBe('skipped-no-canvas');
    expect(vi.mocked(ingestNativeDirtyRect)).not.toHaveBeenCalled();
  });

  it('waits a bounded time for the engine backend, then reports engine-inactive', async () => {
    vi.useFakeTimers();
    vi.mocked(isEngineBackendActive).mockReturnValue(false);
    const pending = uploadPdfTileToEngine(baseParams({ layerId: 'pdf-layer-inactive' }));
    await vi.advanceTimersByTimeAsync(5_100);
    const result = await pending;
    expect(result.status).toBe('engine-inactive');
    expect(vi.mocked(ingestNativeDirtyRect)).not.toHaveBeenCalled();
  });

  it('serializes concurrent uploads per layer (deterministic last-writer-wins)', async () => {
    const order: string[] = [];
    vi.mocked(ingestNativeDirtyRect).mockImplementation(async (params) => {
      order.push(`start:${params.layerId}`);
      await new Promise((r) => setTimeout(r, 30));
      order.push(`end:${params.layerId}`);
      return null;
    });
    const layerId = 'pdf-layer-serial';
    const first = uploadPdfTileToEngine(
      baseParams({ layerId, tile: makeTile({ pageIndex: 0 }), resample: fakeResample(new Uint8Array(4)) })
    );
    const second = uploadPdfTileToEngine(
      baseParams({ layerId, tile: makeTile({ pageIndex: 1 }), resample: fakeResample(new Uint8Array(4)) })
    );
    await Promise.all([first, second]);
    expect(order).toEqual([`start:${layerId}`, `end:${layerId}`, `start:${layerId}`, `end:${layerId}`]);
  });
});

describe('resampleTileToRgba', () => {
  it('takes the 1:1 fast path and returns tile.rgba directly without creating a <canvas>', () => {
    const tile = makeTile({ width: 100, height: 100 });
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

  it('returns tile.rgba on 1:1 even without a DOM (node-only vitest environment)', () => {
    const tile = makeTile({ width: 100, height: 100 });
    expect(resampleTileToRgba(tile, 100, 100)).toBe(tile.rgba);
  });

  it('returns null when resampling is needed without a DOM', () => {
    expect(resampleTileToRgba(makeTile({ width: 100, height: 100 }), 200, 200)).toBeNull();
  });
});