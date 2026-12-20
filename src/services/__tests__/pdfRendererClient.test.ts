import { describe, expect, it, vi } from 'vitest';
import { createPdfTileCache } from '../pdfTileCache';
import {
  PdfRendererClient,
  toTransferableArrayBuffer,
  type PdfRenderBackend,
  type PdfRenderedTile,
  type PdfRenderRequest,
  type PdfTextSpan,
} from '../pdf';

function makeFakeBackend(bytesPerTile = 1024): {
  backend: PdfRenderBackend;
  initCalls: number;
  loadCalls: string[];
  renderCalls: PdfRenderRequest[];
  textCalls: Array<{ sourceId: string; pageIndex: number }>;
  disposed: boolean;
} {
  const loaded = new Set<string>();
  const state = {
    initCalls: 0,
    loadCalls: [] as string[],
    renderCalls: [] as PdfRenderRequest[],
    textCalls: [] as Array<{ sourceId: string; pageIndex: number }>,
    disposed: false,
    backend: null as unknown as PdfRenderBackend,
  };

  state.backend = {
    async init() {
      state.initCalls += 1;
    },
    async loadDocument(sourceId: string) {
      loaded.add(sourceId);
      state.loadCalls.push(sourceId);
      return { pageCount: 3 };
    },
    hasDocument(sourceId: string) {
      return loaded.has(sourceId);
    },
    async getPageSize() {
      return { widthPt: 600, heightPt: 800 };
    },
    async renderPage(request: PdfRenderRequest): Promise<PdfRenderedTile> {
      state.renderCalls.push({ ...request, cropRect: request.cropRect ? [...request.cropRect] : null });
      const rgba = new Uint8Array(bytesPerTile);
      rgba.fill(request.pageIndex + (request.renderBg === 'transparent' ? 10 : 100));
      return {
        ...request,
        width: 16,
        height: 16,
        pageWidthPt: 600,
        pageHeightPt: 800,
        rgba,
      };
    },
    async extractTextSpans(sourceId: string, pageIndex: number): Promise<PdfTextSpan[]> {
      state.textCalls.push({ sourceId, pageIndex });
      return [
        {
          text: `Page ${pageIndex} hello`,
          rect: [10, 20, 120, 18],
          pageIndex,
        },
      ];
    },
    unloadDocument(sourceId: string) {
      loaded.delete(sourceId);
    },
    dispose() {
      loaded.clear();
      state.disposed = true;
    },
  };

  return state;
}

function makeFakeSourceLoader(data: Record<string, Uint8Array>) {
  return {
    readPdfSourceBytes: vi.fn(async (_docId: string, sourceId: string) => data[sourceId] ?? null),
  };
}

describe('PdfRendererClient ↔ PdfTileCache', () => {
  it('stays lazy until the first PDF request (Invariant 1)', () => {
    const fake = makeFakeBackend();
    const loader = makeFakeSourceLoader({ 'src-1': new Uint8Array([1, 2, 3]) });
    const client = new PdfRendererClient({
      backend: fake.backend,
      sourceLoader: loader,
    });

    expect(client.isInitialized()).toBe(false);
    expect(fake.initCalls).toBe(0);
    expect(loader.readPdfSourceBytes).not.toHaveBeenCalled();
  });

  it('caches rendered tiles in PdfTileCache and hits without re-rendering', async () => {
    const fake = makeFakeBackend(1024);
    const loader = makeFakeSourceLoader({ 'src-1': new Uint8Array([1, 2, 3]) });
    const cache = createPdfTileCache({ budgetBytes: 8192 });
    const client = new PdfRendererClient({
      backend: fake.backend,
      sourceLoader: loader,
      tileCache: cache,
    });

    const req: PdfRenderRequest = {
      sourceId: 'src-1',
      pageIndex: 0,
      cropRect: null,
      zoomTier: 1,
      renderBg: 'opaque',
    };

    const first = await client.renderTile('doc-a', req);
    const second = await client.renderTile('doc-a', req);

    expect(client.isInitialized()).toBe(true);
    expect(fake.initCalls).toBe(1);
    expect(loader.readPdfSourceBytes).toHaveBeenCalledTimes(1);
    expect(fake.renderCalls).toHaveLength(1);
    expect(second.rgba).toEqual(first.rgba);
    expect(cache.getStats().hits).toBe(1);
    expect(cache.getStats().misses).toBe(1);
  });

  it('keeps transparent and opaque renders distinct in the cache', async () => {
    const fake = makeFakeBackend(1024);
    const loader = makeFakeSourceLoader({ 'src-1': new Uint8Array([1, 2, 3]) });
    const cache = createPdfTileCache({ budgetBytes: 8192 });
    const client = new PdfRendererClient({
      backend: fake.backend,
      sourceLoader: loader,
      tileCache: cache,
    });

    const opaque = await client.renderTile('doc-a', {
      sourceId: 'src-1',
      pageIndex: 0,
      cropRect: null,
      zoomTier: 1,
      renderBg: 'opaque',
    });
    const transparent = await client.renderTile('doc-a', {
      sourceId: 'src-1',
      pageIndex: 0,
      cropRect: null,
      zoomTier: 1,
      renderBg: 'transparent',
    });

    expect(fake.renderCalls).toHaveLength(2);
    expect(opaque.rgba[0]).toBe(100);
    expect(transparent.rgba[0]).toBe(10);
    expect(cache.getEntryCount()).toBe(2);
  });

  it('evicts least-recently-used tiles when budget is exceeded and re-renders on miss', async () => {
    const fake = makeFakeBackend(1024);
    const loader = makeFakeSourceLoader({ 'src-1': new Uint8Array([1, 2, 3]) });
    const cache = createPdfTileCache({ budgetBytes: 2048 });
    const client = new PdfRendererClient({
      backend: fake.backend,
      sourceLoader: loader,
      tileCache: cache,
    });

    await client.renderTile('doc-a', {
      sourceId: 'src-1',
      pageIndex: 0,
      cropRect: null,
      zoomTier: 1,
      renderBg: 'opaque',
    });
    await client.renderTile('doc-a', {
      sourceId: 'src-1',
      pageIndex: 1,
      cropRect: null,
      zoomTier: 1,
      renderBg: 'opaque',
    });
    // Triggers LRU eviction of page 0
    await client.renderTile('doc-a', {
      sourceId: 'src-1',
      pageIndex: 2,
      cropRect: null,
      zoomTier: 1,
      renderBg: 'opaque',
    });

    expect(cache.getEntryCount()).toBe(2);
    expect(cache.getByteSize()).toBe(2048);
    expect(cache.getStats().evictions).toBe(1);

    // Re-requesting page 0 must re-render because it was evicted
    await client.renderTile('doc-a', {
      sourceId: 'src-1',
      pageIndex: 0,
      cropRect: null,
      zoomTier: 1,
      renderBg: 'opaque',
    });
    expect(fake.renderCalls).toHaveLength(4);
    expect(cache.getStats().evictions).toBe(2);
  });

  it('deduplicates concurrent in-flight tile renders for the same key', async () => {
    const fake = makeFakeBackend(512);
    const loader = makeFakeSourceLoader({ 'src-1': new Uint8Array([9, 9]) });
    const client = new PdfRendererClient({
      backend: fake.backend,
      sourceLoader: loader,
    });

    const req: PdfRenderRequest = {
      sourceId: 'src-1',
      pageIndex: 0,
      cropRect: [10, 20, 200, 300],
      zoomTier: 2,
      renderBg: 'opaque',
    };

    const [a, b] = await Promise.all([
      client.renderTile('doc-a', req),
      client.renderTile('doc-a', req),
    ]);

    expect(fake.renderCalls).toHaveLength(1);
    expect(a.width).toBe(b.width);
  });

  it('extracts and caches text spans matching { text, rect, pageIndex }', async () => {
    const fake = makeFakeBackend();
    const loader = makeFakeSourceLoader({ 'src-1': new Uint8Array([4, 5, 6]) });
    const client = new PdfRendererClient({
      backend: fake.backend,
      sourceLoader: loader,
    });

    const spans1 = await client.extractTextSpans('doc-a', 'src-1', 1);
    const spans2 = await client.extractTextSpans('doc-a', 'src-1', 1);

    expect(fake.textCalls).toHaveLength(1);
    expect(spans1).toEqual([
      {
        text: 'Page 1 hello',
        rect: [10, 20, 120, 18],
        pageIndex: 1,
      },
    ]);
    expect(spans2).toBe(spans1);
  });

  it('disposes cache and backend cleanly', async () => {
    const fake = makeFakeBackend();
    const loader = makeFakeSourceLoader({ 'src-1': new Uint8Array([1, 2]) });
    const cache = createPdfTileCache({ budgetBytes: 4096 });
    const client = new PdfRendererClient({
      backend: fake.backend,
      sourceLoader: loader,
      tileCache: cache,
    });

    await client.renderTile('doc-a', {
      sourceId: 'src-1',
      pageIndex: 0,
      cropRect: null,
      zoomTier: 1,
      renderBg: 'opaque',
    });

    client.dispose();
    expect(fake.disposed).toBe(true);
    expect(cache.isDisposed()).toBe(true);
    await expect(
      client.renderTile('doc-a', {
        sourceId: 'src-1',
        pageIndex: 0,
        cropRect: null,
        zoomTier: 1,
        renderBg: 'opaque',
      })
    ).rejects.toThrow(/disposed/i);
  });

  it('zero-copy transfers full-owned Uint8Arrays and copies subviews', () => {
    const owned = new Uint8Array([10, 20, 30, 40]);
    expect(toTransferableArrayBuffer(owned)).toBe(owned.buffer);

    const backing = new Uint8Array([0, 1, 2, 3, 4, 5]);
    const view = backing.subarray(1, 5);
    const copied = toTransferableArrayBuffer(view);
    expect(copied).not.toBe(backing.buffer);
    expect(Array.from(new Uint8Array(copied))).toEqual([1, 2, 3, 4]);
  });

  it('warmup() stays lazy until called and deduplicates concurrent init calls', async () => {
    const fake = makeFakeBackend();
    const loader = makeFakeSourceLoader({});
    const client = new PdfRendererClient({
      backend: fake.backend,
      sourceLoader: loader,
    });

    expect(client.isInitialized()).toBe(false);
    expect(fake.initCalls).toBe(0);

    await Promise.all([client.warmup(), client.warmup()]);
    expect(client.isInitialized()).toBe(true);
    expect(fake.initCalls).toBe(1);
    expect(loader.readPdfSourceBytes).not.toHaveBeenCalled();
  });

  it('consumes primed in-memory bytes once before falling back to sourceLoader', async () => {
    const fake = makeFakeBackend();
    const diskBytes = new Uint8Array([7, 8, 9]);
    const loader = makeFakeSourceLoader({ 'src-1': diskBytes });
    const client = new PdfRendererClient({
      backend: fake.backend,
      sourceLoader: loader,
    });

    client.primeSourceBytes('doc-a', 'src-1', new Uint8Array([1, 2, 3]));
    await client.ensureSourceLoaded('doc-a', 'src-1');
    expect(loader.readPdfSourceBytes).not.toHaveBeenCalled();
    expect(fake.loadCalls).toEqual(['src-1']);

    // Primed entry is released after handoff; reloading must read from sourceLoader.
    client.unloadSource('doc-a', 'src-1');
    await client.ensureSourceLoaded('doc-a', 'src-1');
    expect(loader.readPdfSourceBytes).toHaveBeenCalledTimes(1);
    expect(fake.loadCalls).toEqual(['src-1', 'src-1']);
  });
});
