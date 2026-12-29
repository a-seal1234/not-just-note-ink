/**
 * TASK-214 (Slice 2) — disposable LRU cache for rendered PDF tiles.
 *
 * DESIGN.md Rev. 2 §4.3: rendered PDF page tiles (WebGPU-ready RGBA bytes the
 * Slice-3 renderer produces from byte-range streamed source PDFs) are
 * EXPENSIVE to regenerate and cheap to throw away. This cache keeps the most
 * recently used tiles within a configurable byte budget and evicts the
 * least-recently-used entries when the budget is exceeded.
 *
 * Keying — every entry is keyed on the full visual identity of a tile:
 *   (source_id, page_index, crop_rect, zoom_tier)
 * Two renders of the same source page with the same crop and zoom tier are
 * the SAME tile; anything else (different source, page, crop or zoom tier)
 * is a different entry. `crop_rect: null` means "full page" and is distinct
 * from any explicit rect.
 *
 * Eviction NEVER touches ink layers — by construction:
 *   - this cache only ever holds bytes the caller explicitly `put()` here
 *     (rendered PDF tiles); it has no reference to, and performs no I/O on,
 *     the ink tile store (`tiles/` in OPFS / the engine's SparseLayerGrid);
 *   - eviction drops PDF tile byte buffers from this in-memory map only.
 *     Ink raster/vector data lives in entirely separate subsystems and is
 *     untouchable from this module.
 *
 * "Disposable" means two things:
 *   1. entries are never pinned — any entry can be evicted at any time and
 *      the renderer must treat a cache miss as "re-render the tile";
 *   2. `dispose()` drops every entry and marks the cache unusable (further
 *     get/put are no-ops), for document-close / teardown flows.
 *
 * Budget: the default (`PDF_TILE_CACHE_DEFAULT_BUDGET_BYTES`, 64 MiB) is a
 * conservative slice of the app's 512 MiB overall memory budget (a rendered
 * A4 page at 150 dpi RGBA is ≈ 8.7 MB, so ~7 full pages fit by default);
 * pass `budgetBytes` to tune it. An entry larger than the whole budget is
 * never cached (`put` returns false) — the renderer re-renders on demand.
 *
 * Slice-3 consumption sketch:
 *   const cache = createPdfTileCache();
 *   const key = { sourceId, pageIndex, cropRect, zoomTier };
 *   let tile = cache.get(key);
 *   if (!tile) { tile = await renderPdfTile(...); cache.put(key, tile); }
 */

/**
 * Visual identity of one cached PDF tile.
 * - `sourceId` references `manifest.sources[].id` (the ingested PDF).
 * - `pageIndex` is the 0-based PDF page index.
 * - `cropRect` is `[x, y, w, h]` in PDF points; `null` = full page.
 * - `zoomTier` is the renderer's discrete zoom level (tiles are cached per
 *   tier, not per arbitrary scale — the renderer quantizes zoom to tiers).
 */
export interface PdfTileCacheKey {
  sourceId: string;
  pageIndex: number;
  cropRect: readonly [number, number, number, number] | null;
  zoomTier: number;
}

/**
 * Default byte budget: 64 MiB — fits comfortably inside the 512 MiB overall
 * app memory budget (DESIGN.md §4.3) while still caching several full pages
 * of rendered tiles. Configurable per cache instance.
 */
export const PDF_TILE_CACHE_DEFAULT_BUDGET_BYTES = 64 * 1024 * 1024;

/** Hard ceiling sanity check: the default must stay inside 512 MiB. */
const PDF_TILE_CACHE_OVERALL_BUDGET_BYTES = 512 * 1024 * 1024;

export interface PdfTileCacheOptions {
  /**
   * Maximum total bytes held by the cache. Must be a positive finite number
   * and (sanity) no larger than the 512 MiB overall app budget. Defaults to
   * {@link PDF_TILE_CACHE_DEFAULT_BUDGET_BYTES}.
   */
  budgetBytes?: number;
}

/** Observability counters (cheap; no allocation on the hot path). */
export interface PdfTileCacheStats {
  hits: number;
  misses: number;
  evictions: number;
  /** Entries rejected because a single tile exceeded the whole budget. */
  oversizeRejects: number;
}

const KEY_SEPARATOR = '\u0000';

/**
 * Deterministic string key for a {@link PdfTileCacheKey}.
 *
 * Numbers are serialized with their exact JS string representation (same
 * double → same string), so two callers passing equal crop rects / zoom tiers
 * always collide on the same key. `cropRect: null` serializes to `full` and
 * is distinct from any explicit rect. Throws on structurally invalid keys
 * (empty sourceId, non-integer/negative page index, non-finite numbers) so
 * garbage never silently pollutes the cache.
 */
export function pdfTileCacheKeyString(key: PdfTileCacheKey): string {
  if (!key || typeof key.sourceId !== 'string' || !key.sourceId.trim()) {
    throw new Error('pdfTileCache: key.sourceId must be a non-empty string');
  }
  if (
    !Number.isInteger(key.pageIndex) ||
    key.pageIndex < 0
  ) {
    throw new Error('pdfTileCache: key.pageIndex must be a non-negative integer');
  }
  if (!Number.isFinite(key.zoomTier)) {
    throw new Error('pdfTileCache: key.zoomTier must be finite');
  }
  let cropPart = 'full';
  if (key.cropRect !== null && key.cropRect !== undefined) {
    const rect = key.cropRect;
    if (
      !Array.isArray(rect) ||
      rect.length !== 4 ||
      rect.some((v) => typeof v !== 'number' || !Number.isFinite(v))
    ) {
      throw new Error('pdfTileCache: key.cropRect must be null or [x, y, w, h]');
    }
    cropPart = rect.join(',');
  }
  return [key.sourceId, key.pageIndex, cropPart, key.zoomTier].join(KEY_SEPARATOR);
}

interface CacheEntry {
  bytes: Uint8Array;
}

/**
 * In-memory LRU cache of rendered PDF tiles. Not thread-safe (single JS
 * thread); not reactive — consumers poll/subscribe through their own flows.
 */
export class PdfTileCache {
  private readonly budgetBytes: number;
  /** Insertion-ordered map: first = least recently used, last = most recent. */
  private readonly entries = new Map<string, CacheEntry>();
  private usedBytes = 0;
  private disposed = false;
  private statsCounters: PdfTileCacheStats = {
    hits: 0,
    misses: 0,
    evictions: 0,
    oversizeRejects: 0,
  };

  constructor(options: PdfTileCacheOptions = {}) {
    const budget = options.budgetBytes ?? PDF_TILE_CACHE_DEFAULT_BUDGET_BYTES;
    if (!Number.isFinite(budget) || budget <= 0) {
      throw new Error(
        `pdfTileCache: budgetBytes must be a positive finite number (got ${String(budget)})`
      );
    }
    if (budget > PDF_TILE_CACHE_OVERALL_BUDGET_BYTES) {
      throw new Error(
        `pdfTileCache: budgetBytes ${budget} exceeds the 512 MiB overall app budget`
      );
    }
    this.budgetBytes = budget;
  }

  /** Configured total byte budget. */
  getBudgetBytes(): number {
    return this.budgetBytes;
  }

  /** Current total bytes held by cached tiles. */
  getByteSize(): number {
    return this.usedBytes;
  }

  /** Current number of cached entries. */
  getEntryCount(): number {
    return this.entries.size;
  }

  /** True after {@link PdfTileCache.dispose}. */
  isDisposed(): boolean {
    return this.disposed;
  }

  /** Hit/miss/eviction counters (snapshot copy). */
  getStats(): PdfTileCacheStats {
    return { ...this.statsCounters };
  }

  /**
   * Look up a tile and promote it to most-recently-used. Returns null on a
   * miss (including after {@link PdfTileCache.dispose}) — callers must treat
   * every miss as "re-render the tile".
   */
  get(key: PdfTileCacheKey): Uint8Array | null {
    if (this.disposed) return null;
    const mapKey = pdfTileCacheKeyString(key);
    const entry = this.entries.get(mapKey);
    if (!entry) {
      this.statsCounters.misses += 1;
      return null;
    }
    // Promote to MRU (Map iteration order = LRU order).
    this.entries.delete(mapKey);
    this.entries.set(mapKey, entry);
    this.statsCounters.hits += 1;
    return entry.bytes;
  }

  /**
   * Cache a rendered tile under `key`, evicting least-recently-used entries
   * until the budget fits. Returns true when the tile is cached, false when
   * it was rejected (disposed cache, or a single tile larger than the whole
   * budget — such tiles are never cached; re-render on demand instead).
   *
   * Re-putting an existing key replaces the entry (byte accounting stays
   * exact) and promotes it to MRU.
   */
  put(key: PdfTileCacheKey, bytes: Uint8Array): boolean {
    if (this.disposed) return false;
    const mapKey = pdfTileCacheKeyString(key);
    const size = bytes.byteLength;

    if (size > this.budgetBytes) {
      // A tile bigger than the entire budget can never fit: reject it and
      // leave any existing entry for this key untouched.
      this.statsCounters.oversizeRejects += 1;
      return false;
    }

    // Replace-in-place accounting when the key already exists.
    const existing = this.entries.get(mapKey);
    if (existing) {
      this.usedBytes -= existing.bytes.byteLength;
      this.entries.delete(mapKey);
    }

    this.entries.set(mapKey, { bytes });
    this.usedBytes += size;
    this.evictOverBudget();
    return true;
  }

  /** True when a tile is cached under `key` (does NOT promote / no stats). */
  has(key: PdfTileCacheKey): boolean {
    if (this.disposed) return false;
    return this.entries.has(pdfTileCacheKeyString(key));
  }

  /** Drop one entry; returns true when it existed. */
  delete(key: PdfTileCacheKey): boolean {
    if (this.disposed) return false;
    const mapKey = pdfTileCacheKeyString(key);
    const entry = this.entries.get(mapKey);
    if (!entry) return false;
    this.entries.delete(mapKey);
    this.usedBytes -= entry.bytes.byteLength;
    return true;
  }

  /** Drop every entry (cache stays usable). */
  clear(): void {
    this.entries.clear();
    this.usedBytes = 0;
  }

  /**
   * Drop every entry and mark the cache disposed: subsequent get/put/has/
   * delete are no-ops. For document-close / teardown flows.
   */
  dispose(): void {
    this.clear();
    this.disposed = true;
  }

  /** Cached entries in LRU order (least → most recently used). */
  keysInLruOrder(): string[] {
    return Array.from(this.entries.keys());
  }

  private evictOverBudget(): void {
    while (this.usedBytes > this.budgetBytes && this.entries.size > 0) {
      const lruKey = this.entries.keys().next().value;
      if (lruKey === undefined) break;
      const lruEntry = this.entries.get(lruKey);
      this.entries.delete(lruKey);
      if (lruEntry) this.usedBytes -= lruEntry.bytes.byteLength;
      this.statsCounters.evictions += 1;
    }
  }
}

/** Factory convenience (mirrors the `createWebDocumentStorage` convention). */
export function createPdfTileCache(options: PdfTileCacheOptions = {}): PdfTileCache {
  return new PdfTileCache(options);
}