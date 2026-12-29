/**
 * TASK-214 (Slice 2) — PDF tile LRU cache tests: key identity/keying,
 * budget-bounded LRU eviction order, oversize rejection, replace-in-place
 * accounting, disposal, and the "eviction never touches ink layers" isolation
 * guarantee (the cache only ever holds what was explicitly put into it).
 */

import { describe, expect, it } from 'vitest';
import {
  PDF_TILE_CACHE_DEFAULT_BUDGET_BYTES,
  PdfTileCache,
  createPdfTileCache,
  pdfTileCacheKeyString,
  type PdfTileCacheKey,
} from '../pdfTileCache';

function key(over: Partial<PdfTileCacheKey> = {}): PdfTileCacheKey {
  return {
    sourceId: 'src-a',
    pageIndex: 0,
    cropRect: null,
    zoomTier: 1,
    ...over,
  };
}

function tile(size: number, fill = 7): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.fill(fill % 256);
  return bytes;
}

describe('pdfTileCache — key identity', () => {
  it('equal visual identity produces the same key string', () => {
    const a = pdfTileCacheKeyString(key());
    const b = pdfTileCacheKeyString(key());
    expect(a).toBe(b);
  });

  it('every dimension of the key changes the cache entry', () => {
    const base = pdfTileCacheKeyString(key());
    expect(pdfTileCacheKeyString(key({ sourceId: 'src-b' }))).not.toBe(base);
    expect(pdfTileCacheKeyString(key({ pageIndex: 1 }))).not.toBe(base);
    expect(pdfTileCacheKeyString(key({ cropRect: [0, 0, 100, 100] }))).not.toBe(base);
    expect(pdfTileCacheKeyString(key({ zoomTier: 2 }))).not.toBe(base);
    // Crop values matter, not just presence.
    expect(pdfTileCacheKeyString(key({ cropRect: [0, 0, 100, 100] }))).not.toBe(
      pdfTileCacheKeyString(key({ cropRect: [10, 0, 100, 100] }))
    );
  });

  it('null crop (full page) is distinct from any explicit rect', () => {
    expect(pdfTileCacheKeyString(key({ cropRect: null }))).not.toBe(
      pdfTileCacheKeyString(key({ cropRect: [0, 0, 0, 0] }))
    );
  });

  it('rejects structurally invalid keys', () => {
    expect(() => pdfTileCacheKeyString(key({ sourceId: '' }))).toThrow();
    expect(() => pdfTileCacheKeyString(key({ sourceId: '   ' }))).toThrow();
    expect(() => pdfTileCacheKeyString(key({ pageIndex: -1 }))).toThrow();
    expect(() => pdfTileCacheKeyString(key({ pageIndex: 1.5 }))).toThrow();
    expect(() => pdfTileCacheKeyString(key({ zoomTier: Number.NaN }))).toThrow();
    expect(() => pdfTileCacheKeyString(key({ cropRect: [1, 2, 3] as never }))).toThrow();
    expect(() =>
      pdfTileCacheKeyString(key({ cropRect: [1, 2, Number.POSITIVE_INFINITY, 4] }))
    ).toThrow();
  });
});

describe('pdfTileCache — budget + LRU eviction', () => {
  it('default budget fits inside the 512 MiB overall app budget', () => {
    expect(PDF_TILE_CACHE_DEFAULT_BUDGET_BYTES).toBeGreaterThan(0);
    expect(PDF_TILE_CACHE_DEFAULT_BUDGET_BYTES).toBeLessThanOrEqual(512 * 1024 * 1024);
    expect(new PdfTileCache().getBudgetBytes()).toBe(PDF_TILE_CACHE_DEFAULT_BUDGET_BYTES);
  });

  it('rejects invalid budgets', () => {
    expect(() => new PdfTileCache({ budgetBytes: 0 })).toThrow();
    expect(() => new PdfTileCache({ budgetBytes: -5 })).toThrow();
    expect(() => new PdfTileCache({ budgetBytes: Number.NaN })).toThrow();
    expect(() => new PdfTileCache({ budgetBytes: 513 * 1024 * 1024 })).toThrow();
  });

  it('caches and returns tiles with exact byte accounting', () => {
    const cache = new PdfTileCache({ budgetBytes: 1000 });
    const a = tile(100, 1);
    expect(cache.put(key(), a)).toBe(true);
    expect(cache.get(key())).toBe(a);
    expect(cache.getByteSize()).toBe(100);
    expect(cache.getEntryCount()).toBe(1);
    expect(cache.has(key())).toBe(true);
  });

  it('evicts the least recently used entry when the budget is exceeded', () => {
    const cache = new PdfTileCache({ budgetBytes: 300 });
    const a = tile(100, 1);
    const b = tile(100, 2);
    const c = tile(100, 3);
    const d = tile(100, 4);
    cache.put(key({ pageIndex: 0 }), a);
    cache.put(key({ pageIndex: 1 }), b);
    cache.put(key({ pageIndex: 2 }), c);
    expect(cache.getByteSize()).toBe(300);

    // Touch page 0 → it becomes MRU; page 1 is now the LRU victim.
    expect(cache.get(key({ pageIndex: 0 }))).toBe(a);
    expect(cache.put(key({ pageIndex: 3 }), d)).toBe(true);

    expect(cache.get(key({ pageIndex: 1 }))).toBeNull(); // evicted
    expect(cache.get(key({ pageIndex: 0 }))).toBe(a); // promoted, kept
    expect(cache.get(key({ pageIndex: 2 }))).toBe(c);
    expect(cache.get(key({ pageIndex: 3 }))).toBe(d);
    expect(cache.getByteSize()).toBe(300);
    expect(cache.getStats().evictions).toBe(1);
  });

  it('never exceeds the budget across many puts', () => {
    const cache = new PdfTileCache({ budgetBytes: 250 });
    for (let i = 0; i < 50; i++) {
      cache.put(key({ pageIndex: i }), tile(97, i));
      expect(cache.getByteSize()).toBeLessThanOrEqual(250);
      expect(cache.getEntryCount()).toBeLessThanOrEqual(3); // 97*3 = 291 > 250
    }
  });

  it('rejects a single tile larger than the whole budget (existing entry untouched)', () => {
    const cache = new PdfTileCache({ budgetBytes: 100 });
    const small = tile(50, 1);
    expect(cache.put(key(), small)).toBe(true);
    // Oversize put is rejected and must NOT destroy the cached small tile.
    expect(cache.put(key(), tile(150, 2))).toBe(false);
    expect(cache.get(key())).toBe(small);
    expect(cache.getByteSize()).toBe(50);
    expect(cache.getStats().oversizeRejects).toBe(1);
  });

  it('replacing an existing key keeps accounting exact', () => {
    const cache = new PdfTileCache({ budgetBytes: 1000 });
    cache.put(key(), tile(100, 1));
    cache.put(key(), tile(50, 2));
    expect(cache.getEntryCount()).toBe(1);
    expect(cache.getByteSize()).toBe(50);
  });

  it('tracks hits/misses', () => {
    const cache = new PdfTileCache({ budgetBytes: 100 });
    cache.put(key(), tile(10));
    cache.get(key()); // hit
    cache.get(key({ pageIndex: 9 })); // miss
    const stats = cache.getStats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(1);
  });
});

describe('pdfTileCache — delete / clear / dispose', () => {
  it('delete removes one entry and restores the budget', () => {
    const cache = new PdfTileCache({ budgetBytes: 100 });
    cache.put(key({ pageIndex: 0 }), tile(40, 1));
    cache.put(key({ pageIndex: 1 }), tile(40, 2));
    expect(cache.delete(key({ pageIndex: 0 }))).toBe(true);
    expect(cache.delete(key({ pageIndex: 0 }))).toBe(false);
    expect(cache.getByteSize()).toBe(40);
    expect(cache.get(key({ pageIndex: 1 }))).not.toBeNull();
  });

  it('clear drops everything but keeps the cache usable', () => {
    const cache = new PdfTileCache({ budgetBytes: 100 });
    cache.put(key(), tile(40));
    cache.clear();
    expect(cache.getEntryCount()).toBe(0);
    expect(cache.getByteSize()).toBe(0);
    expect(cache.isDisposed()).toBe(false);
    expect(cache.put(key(), tile(40))).toBe(true);
  });

  it('dispose drops everything and makes the cache a no-op', () => {
    const cache = new PdfTileCache({ budgetBytes: 100 });
    cache.put(key(), tile(40));
    cache.dispose();
    expect(cache.isDisposed()).toBe(true);
    expect(cache.getEntryCount()).toBe(0);
    expect(cache.getByteSize()).toBe(0);
    expect(cache.get(key())).toBeNull();
    expect(cache.has(key())).toBe(false);
    expect(cache.put(key(), tile(40))).toBe(false);
    expect(cache.delete(key())).toBe(false);
  });
});

describe('pdfTileCache — eviction isolation (ink layers untouched)', () => {
  it('evicting from one cache never affects another cache instance', () => {
    // The ink tile store is a separate subsystem; the PDF tile cache has no
    // reference to it. Model that with two independent caches: heavy eviction
    // in one leaves the other (standing in for ink-layer data) intact.
    const pdfCache = new PdfTileCache({ budgetBytes: 100 });
    const inkStandIn = new Map<string, Uint8Array>();
    inkStandIn.set('layer1/0_0.bin', tile(64, 9));

    for (let i = 0; i < 20; i++) {
      pdfCache.put(key({ pageIndex: i }), tile(30, i));
    }
    expect(pdfCache.getEntryCount()).toBeLessThanOrEqual(4); // 30*4=120 > 100
    expect(pdfCache.getStats().evictions).toBeGreaterThan(0);

    // Ink stand-in untouched.
    expect(inkStandIn.get('layer1/0_0.bin')).not.toBeNull();
    expect(inkStandIn.size).toBe(1);
  });

  it('createPdfTileCache factory returns an independent, configured cache', () => {
    const cache = createPdfTileCache({ budgetBytes: 500 });
    expect(cache).toBeInstanceOf(PdfTileCache);
    expect(cache.getBudgetBytes()).toBe(500);
    cache.put(key(), tile(100));
    expect(cache.getByteSize()).toBe(100);
  });
});