/**
 * PR 6 — Unit tests for the debounced viewport-adaptive `PdfLodController`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PDF_LOD_DEBOUNCE_MS,
  PdfLodController,
  computeLodPlan,
  computeVisibleDocRect,
  viewportCssToDoc,
  type PdfLodBaseInfo,
  type PdfLodCameraView,
} from '../pdfLodController';
import { PDF_MAX_LOD_DIMENSION } from '../pdfCoordinates';
import type { PdfRendererClient } from '../pdfRendererClient';
import type { PdfRenderedViewportRect, PdfViewportRectRequest } from '../types';

function makeBase(overrides: Partial<PdfLodBaseInfo> = {}): PdfLodBaseInfo {
  return {
    docId: 'doc-1',
    layerId: 'pdf-1',
    sourceId: 'src-1',
    pageIndex: 0,
    renderBg: 'opaque',
    // Typical A4 300 DPI canvas paired with 108 DPI base render (~0.36x base density).
    docWidth: 2480,
    docHeight: 3508,
    pageWidthPt: 595,
    pageHeightPt: 842,
    baseWidth: 893,
    baseHeight: 1263,
    ...overrides,
  };
}

function makeView(overrides: Partial<PdfLodCameraView> = {}): PdfLodCameraView {
  return {
    viewportWidth: 1280,
    viewportHeight: 800,
    // Center of canvas at center of viewport:
    pan: { x: 640, y: 400 },
    zoom: 1,
    rotation: 0,
    flipX: false,
    flipY: false,
    dpr: 1,
    ...overrides,
  };
}

function makeFakeClient() {
  const renderCalls: Array<{
    docId: string;
    req: PdfViewportRectRequest;
    requestKey?: string;
    resolve: (res: PdfRenderedViewportRect | null) => void;
  }> = [];
  const cancelKeys: string[] = [];

  const client = {
    renderViewportRect: vi.fn(
      (docId: string, req: PdfViewportRectRequest, opts?: { requestKey?: string }) =>
        new Promise<PdfRenderedViewportRect | null>((resolve) => {
          renderCalls.push({ docId, req, requestKey: opts?.requestKey, resolve });
        })
    ),
    cancelViewportRect: vi.fn((key: string) => {
      cancelKeys.push(key);
    }),
  } as unknown as PdfRendererClient;

  return { client, renderCalls, cancelKeys };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('LOD geometry helpers', () => {
  it('inverts formatArtboardTransform exactly under pan, zoom, rotation, and flip', () => {
    const docW = 1000;
    const docH = 800;
    const pan = { x: 320, y: 240 };
    const zoom = 2.5;
    const rotation = 37;
    const flipX = true;
    const flipY = false;

    const target = { x: 213.5, y: 642.25 };
    const cx = (target.x - docW / 2) * (flipX ? -1 : 1);
    const cy = (target.y - docH / 2) * (flipY ? -1 : 1);
    const rad = (rotation * Math.PI) / 180;
    const rx = cx * Math.cos(rad) - cy * Math.sin(rad);
    const ry = cx * Math.sin(rad) + cy * Math.cos(rad);
    const cssX = pan.x + rx * zoom;
    const cssY = pan.y + ry * zoom;

    const inv = viewportCssToDoc(cssX, cssY, docW, docH, pan, zoom, rotation, flipX, flipY);
    expect(inv.x).toBeCloseTo(target.x, 5);
    expect(inv.y).toBeCloseTo(target.y, 5);
  });

  it('computes rotated AABB clamped to page bounds with overscan margin', () => {
    const rect = computeVisibleDocRect(1000, 1000, makeView({
      viewportWidth: 400,
      viewportHeight: 300,
      pan: { x: 200, y: 150 },
      zoom: 2,
      rotation: 45,
    }));
    expect(rect).not.toBeNull();
    const [x, y, w, h] = rect!;
    // Unrotated half-extents = (100, 75); at 45° diagonal extent exceeds 100 on both axes.
    expect(w).toBeGreaterThan(200);
    expect(h).toBeGreaterThan(200);
    expect(x).toBeGreaterThanOrEqual(0);
    expect(y).toBeGreaterThanOrEqual(0);
    expect(x + w).toBeLessThanOrEqual(1000);
    expect(y + h).toBeLessThanOrEqual(1000);
  });

  it('returns clear when screen density <= 1.15x base density and clamps <= 2048px when zoomed in', () => {
    const base = makeBase(); // baseDensity = 893 / 2480 = 0.36
    expect(computeLodPlan(base, makeView({ zoom: 0.3, dpr: 1 })).kind).toBe('clear');
    expect(computeLodPlan(base, makeView({ zoom: 0.4, dpr: 1 })).kind).toBe('clear');

    const hi = computeLodPlan(base, makeView({ zoom: 6, dpr: 2 }));
    expect(hi.kind).toBe('render');
    if (hi.kind === 'render') {
      expect(hi.pixelWidth).toBeLessThanOrEqual(PDF_MAX_LOD_DIMENSION);
      expect(hi.pixelHeight).toBeLessThanOrEqual(PDF_MAX_LOD_DIMENSION);
    }
  });

  it('triggers HiDPI LOD at zoom = 0.85, dpr = 2.5 even when base matches doc dimensions', () => {
    const base = makeBase({
      docWidth: 893,
      docHeight: 1263,
      baseWidth: 893,
      baseHeight: 1263,
    }); // baseDensity = 1.0, threshold = 1.15

    // At 1x DPR, 85% zoom stays on base quad (0.85 <= 1.15).
    expect(computeLodPlan(base, makeView({ zoom: 0.85, dpr: 1.0 })).kind).toBe('clear');

    // On a 2.5x HiDPI tablet, effective density is 0.85 * 2.5 = 2.125 > 1.15 -> triggers LOD.
    const hidpi = computeLodPlan(base, makeView({ zoom: 0.85, dpr: 2.5 }));
    expect(hidpi.kind).toBe('render');
  });
});

describe('PdfLodController', () => {
  it('upgrades to crisp LOD after 140 ms debounce on HiDPI tablet (zoom = 0.85, dpr = 2.5)', async () => {
    const { client, renderCalls } = makeFakeClient();
    const uploadLod = vi.fn(async () => ({ status: 'uploaded' as const }));
    const clearLod = vi.fn(async () => undefined);
    const ctrl = new PdfLodController({ client, uploadLod, clearLod });

    ctrl.setBase(
      makeBase({
        docWidth: 893,
        docHeight: 1263,
        baseWidth: 893,
        baseHeight: 1263,
      })
    );
    ctrl.updateView(makeView({ zoom: 0.85, dpr: 2.5 }));

    await vi.advanceTimersByTimeAsync(PDF_LOD_DEBOUNCE_MS - 10);
    expect(renderCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(20);
    expect(renderCalls).toHaveLength(1);
    const call = renderCalls[0];
    call.resolve({
      sourceId: 'src-1',
      pageIndex: 0,
      rectPt: call.req.rectPt,
      renderBg: 'opaque',
      width: 1024,
      height: 1280,
      pageWidthPt: 595,
      pageHeightPt: 842,
      rgba: new Uint8Array(4),
    });

    await vi.waitFor(() => expect(uploadLod).toHaveBeenCalledTimes(1));
    expect(clearLod).not.toHaveBeenCalled();
  });
  it('debounces zoom-in LOD render and uploads exact docRect mapped from PDF points', async () => {
    const { client, renderCalls } = makeFakeClient();
    const uploadLod = vi.fn(async () => ({ status: 'uploaded' as const }));
    const clearLod = vi.fn(async () => undefined);
    const ctrl = new PdfLodController({ client, uploadLod, clearLod });

    ctrl.setBase(makeBase());
    ctrl.updateView(makeView({ zoom: 2.0, dpr: 1 }));

    // Must NOT fire before settle debounce expires.
    await vi.advanceTimersByTimeAsync(PDF_LOD_DEBOUNCE_MS - 10);
    expect(renderCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(20);
    expect(renderCalls).toHaveLength(1);
    const call = renderCalls[0];
    call.resolve({
      sourceId: 'src-1',
      pageIndex: 0,
      rectPt: call.req.rectPt,
      renderBg: 'opaque',
      width: 1024,
      height: 640,
      pageWidthPt: 595,
      pageHeightPt: 842,
      rgba: new Uint8Array(4),
    });

    await vi.waitFor(() => expect(uploadLod).toHaveBeenCalledTimes(1));
    const uploaded = (uploadLod.mock.calls as unknown[][])[0][0] as { docRect: [number, number, number, number] };
    expect(uploaded.docRect[2]).toBeGreaterThan(0);
    expect(uploaded.docRect[3]).toBeGreaterThan(0);
  });

  it('rapid zoom cancels stale timers and drops stale in-flight responses', async () => {
    const { client, renderCalls, cancelKeys } = makeFakeClient();
    const uploadLod = vi.fn(async () => ({ status: 'uploaded' as const }));
    const clearLod = vi.fn(async () => undefined);
    const ctrl = new PdfLodController({ client, uploadLod, clearLod });

    ctrl.setBase(makeBase());
    ctrl.updateView(makeView({ zoom: 1.5 }));
    await vi.advanceTimersByTimeAsync(50);
    ctrl.updateView(makeView({ zoom: 2.0 }));
    await vi.advanceTimersByTimeAsync(50);
    ctrl.updateView(makeView({ zoom: 3.0 }));
    await vi.advanceTimersByTimeAsync(PDF_LOD_DEBOUNCE_MS + 10);

    // Only the final settled zoom fires a render.
    expect(renderCalls).toHaveLength(1);

    // Now start a new zoom while the previous render is still in flight.
    ctrl.updateView(makeView({ zoom: 5.0 }));
    expect(cancelKeys.length).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(PDF_LOD_DEBOUNCE_MS + 10);
    expect(renderCalls).toHaveLength(2);

    // Resolve stale first render — must NOT upload!
    renderCalls[0].resolve({
      sourceId: 'src-1', pageIndex: 0, rectPt: [0, 0, 100, 100], renderBg: 'opaque',
      width: 64, height: 64, pageWidthPt: 595, pageHeightPt: 842, rgba: new Uint8Array(4),
    });
    await Promise.resolve();
    expect(uploadLod).not.toHaveBeenCalled();

    // Resolve fresh second render — uploads cleanly!
    renderCalls[1].resolve({
      sourceId: 'src-1', pageIndex: 0, rectPt: renderCalls[1].req.rectPt, renderBg: 'opaque',
      width: 128, height: 128, pageWidthPt: 595, pageHeightPt: 842, rgba: new Uint8Array(4),
    });
    await vi.waitFor(() => expect(uploadLod).toHaveBeenCalledTimes(1));
  });

  it('clears LOD slot on page switch and on zoom-out <= base density', async () => {
    const { client, renderCalls } = makeFakeClient();
    const uploadLod = vi.fn(async () => ({ status: 'uploaded' as const }));
    const clearLod = vi.fn(async () => undefined);
    const ctrl = new PdfLodController({ client, uploadLod, clearLod });

    ctrl.setBase(makeBase({ pageIndex: 0 }));
    ctrl.updateView(makeView({ zoom: 2.0 }));
    await vi.advanceTimersByTimeAsync(PDF_LOD_DEBOUNCE_MS + 10);
    renderCalls[0].resolve({
      sourceId: 'src-1', pageIndex: 0, rectPt: renderCalls[0].req.rectPt, renderBg: 'opaque',
      width: 512, height: 512, pageWidthPt: 595, pageHeightPt: 842, rgba: new Uint8Array(4),
    });
    await vi.waitFor(() => expect(uploadLod).toHaveBeenCalledTimes(1));

    // Page switch -> clears stale lod immediately.
    ctrl.setBase(makeBase({ pageIndex: 1 }));
    expect(clearLod).toHaveBeenCalledWith('doc-1', 'pdf-1', 'lod');
    await vi.advanceTimersByTimeAsync(PDF_LOD_DEBOUNCE_MS + 10);
    renderCalls[1].resolve({
      sourceId: 'src-1', pageIndex: 1, rectPt: renderCalls[1].req.rectPt, renderBg: 'opaque',
      width: 512, height: 512, pageWidthPt: 595, pageHeightPt: 842, rgba: new Uint8Array(4),
    });
    await vi.waitFor(() => expect(uploadLod).toHaveBeenCalledTimes(2));

    // Zoom back out to <= 1.15x base density -> clears lod immediately.
    clearLod.mockClear();
    ctrl.updateView(makeView({ zoom: 0.35 }));
    expect(clearLod).toHaveBeenCalledWith('doc-1', 'pdf-1', 'lod');
  });
});
