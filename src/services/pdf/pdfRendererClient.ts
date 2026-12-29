/**
 * Main-thread client for the dedicated PDFium WASM Web Worker.
 *
 * - STRICTLY lazy: constructing this client does NOT spawn the worker or fetch
 *   `pdfium.wasm`. Initialization occurs only on the first PDF request, keeping
 *   1-click New Blank Note fast (Invariant 1).
 * - Reuses `PdfTileCache` (default 64 MiB LRU budget) for disposable RGBA tiles.
 * - Reuses `webDocumentStorage.readPdfSourceBytes()` (built on OPFS byte-range
 *   reads via `readPdfRange`) to load PDF source bytes on demand.
 */

import { PdfTileCache, createPdfTileCache, pdfTileCacheKeyString } from '../pdfTileCache';
import { webDocumentStorage } from '../../utils/webStorage/webDocumentStorage';
import { makePdfTileCacheKey } from './pdfCoordinates';
import type {
  PdfRenderBackend,
  PdfRenderedTile,
  PdfRenderedViewportRect,
  PdfRenderRequest,
  PdfTextSpan,
  PdfViewportRectRequest,
  PdfWorkerRequest,
  PdfWorkerResponse,
} from './types';

export interface PdfSourceByteLoader {
  readPdfSourceBytes(docId: string, sourceId: string): Promise<Uint8Array | null>;
}

export interface PdfRendererClientOptions {
  /** Override tile cache (defaults to a fresh 64 MiB `PdfTileCache`). */
  tileCache?: PdfTileCache;
  /** Override OPFS source byte loader (defaults to `webDocumentStorage`). */
  sourceLoader?: PdfSourceByteLoader;
  /**
   * Optional injected backend (used by unit tests to bypass Web Worker creation
   * while exercising caching, eviction, deduplication, and text span lookup).
   */
  backend?: PdfRenderBackend;
  /** Optional custom `pdfium.wasm` URL passed to the worker on init. */
  wasmUrl?: string;
}

interface TileMeta {
  width: number;
  height: number;
  pageWidthPt: number;
  pageHeightPt: number;
}

interface PendingRpc {
  resolve: (res: PdfWorkerResponse) => void;
  reject: (err: Error) => void;
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
type PdfWorkerPayload = DistributiveOmit<PdfWorkerRequest, 'id'>;

/**
 * Return a transferable `ArrayBuffer` for `postMessage(..., [buffer])`.
 * Zero-copy when `bytes` owns its full `ArrayBuffer`; falls back to a copy
 * for subviews or `SharedArrayBuffer`-backed views.
 */
export function toTransferableArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
  return bytes.slice().buffer as ArrayBuffer;
}

export class PdfRendererClient {
  private readonly cache: PdfTileCache;
  private readonly sourceLoader: PdfSourceByteLoader;
  private readonly injectedBackend: PdfRenderBackend | null;
  private readonly wasmUrl?: string;

  private worker: Worker | null = null;
  private nextRpcId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly loadedSources = new Set<string>();
  private readonly loadingSources = new Map<string, Promise<void>>();
  /** One-shot in-memory PDF bytes primed right after import to avoid OPFS read-back. */
  private readonly primedSourceBytes = new Map<string, Uint8Array>();
  private readonly inFlightTiles = new Map<string, Promise<PdfRenderedTile>>();
  private readonly tileMeta = new Map<string, TileMeta>();
  private readonly lodGenerations = new Map<string, number>();
  private readonly textSpanCache = new Map<string, PdfTextSpan[]>();
  private readonly inFlightText = new Map<string, Promise<PdfTextSpan[]>>();
  private warmupPromise: Promise<void> | null = null;
  private initStarted = false;
  private disposed = false;

  constructor(options: PdfRendererClientOptions = {}) {
    this.cache = options.tileCache ?? createPdfTileCache();
    this.sourceLoader = options.sourceLoader ?? webDocumentStorage;
    this.injectedBackend = options.backend ?? null;
    this.wasmUrl = options.wasmUrl;
  }

  /** True once the worker or backend has been lazily initialized. */
  isInitialized(): boolean {
    return this.initStarted;
  }

  /** Expose the underlying `PdfTileCache` (for diagnostics / tests). */
  getTileCache(): PdfTileCache {
    return this.cache;
  }

  private ensureWorker(): Worker {
    if (this.disposed) {
      throw new Error('PdfRendererClient has been disposed');
    }
    if (this.worker) return this.worker;

    if (typeof Worker === 'undefined') {
      throw new Error('Web Workers are not available in this environment');
    }

    this.initStarted = true;
    const worker = new Worker(new URL('./pdfWorker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<PdfWorkerResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg);
      } else {
        entry.reject(new Error(msg.error));
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      const err = new Error(event.message || 'PDF worker crashed');
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
    };
    this.worker = worker;
    return worker;
  }

  private sendRpc(
    request: PdfWorkerPayload,
    transfer: Transferable[] = []
  ): Promise<PdfWorkerResponse> {
    const worker = this.ensureWorker();
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ ...request, id } as PdfWorkerRequest, transfer);
    });
  }

  /**
   * Lazily spawn `pdfWorker` and initialize `pdfium.wasm` ahead of page-1 render.
   * Call ONLY after the user explicitly selects/imports a PDF (Invariant 1).
   * Deduplicated across concurrent callers.
   */
  warmup(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error('PdfRendererClient has been disposed'));
    }
    if (this.warmupPromise) return this.warmupPromise;

    const task = (async () => {
      if (this.injectedBackend) {
        if (!this.initStarted) {
          this.initStarted = true;
          await this.injectedBackend.init(this.wasmUrl);
        }
        return;
      }
      await this.sendRpc({ type: 'init', wasmUrl: this.wasmUrl });
    })().catch((err) => {
      this.warmupPromise = null;
      throw err;
    });

    this.warmupPromise = task;
    return task;
  }

  /**
   * Cache freshly-picked PDF bytes for a single handoff into `ensureSourceLoaded`
   * so initial page-1 render skips reading the whole file back out of OPFS.
   * Consumed (and released) immediately when `ensureSourceLoaded` runs.
   */
  primeSourceBytes(docId: string, sourceId: string, bytes: Uint8Array): void {
    if (this.disposed || bytes.byteLength === 0) return;
    this.primedSourceBytes.set(this.sourceKey(docId, sourceId), bytes);
  }

  /** Drop any unconsumed primed bytes for `(docId, sourceId)`. */
  clearPrimedSourceBytes(docId: string, sourceId: string): void {
    this.primedSourceBytes.delete(this.sourceKey(docId, sourceId));
  }

  private async ensureBackendInit(): Promise<void> {
    if (this.injectedBackend) {
      if (!this.initStarted) {
        this.initStarted = true;
        await this.injectedBackend.init(this.wasmUrl);
      }
      return;
    }
    this.ensureWorker();
  }

  private sourceKey(docId: string, sourceId: string): string {
    return `${docId}\u0000${sourceId}`;
  }

  /**
   * Ensure the PDF source bytes are loaded inside the worker/backend.
   * Deduplicates concurrent loads for the same `(docId, sourceId)`.
   */
  async ensureSourceLoaded(docId: string, sourceId: string): Promise<void> {
    await this.ensureBackendInit();
    const sk = this.sourceKey(docId, sourceId);
    if (this.loadedSources.has(sk)) return;

    const existing = this.loadingSources.get(sk);
    if (existing) return existing;

    const promise = (async () => {
      // Consume one-shot primed bytes first so initial render avoids an OPFS read-back.
      const primed = this.primedSourceBytes.get(sk);
      if (primed) {
        this.primedSourceBytes.delete(sk);
      }
      const bytes = primed ?? (await this.sourceLoader.readPdfSourceBytes(docId, sourceId));
      if (!bytes || bytes.byteLength === 0) {
        throw new Error(`PDF source "${sourceId}" not found in document "${docId}"`);
      }

      if (this.injectedBackend) {
        await this.injectedBackend.loadDocument(sourceId, bytes);
      } else {
        const buffer = toTransferableArrayBuffer(bytes);
        await this.sendRpc({ type: 'loadDocument', sourceId, bytes: buffer }, [buffer]);
      }
      this.loadedSources.add(sk);
    })().finally(() => {
      this.loadingSources.delete(sk);
    });

    this.loadingSources.set(sk, promise);
    return promise;
  }

  /**
   * Render a PDF tile (or return it immediately from `PdfTileCache`).
   * Concurrent requests for the same tile key share a single worker render.
   */
  async renderTile(docId: string, request: PdfRenderRequest): Promise<PdfRenderedTile> {
    if (this.disposed) {
      throw new Error('PdfRendererClient has been disposed');
    }

    const cacheKey = makePdfTileCacheKey(request);
    const cacheKeyStr = pdfTileCacheKeyString(cacheKey);
    const cachedBytes = this.cache.get(cacheKey);
    const meta = this.tileMeta.get(cacheKeyStr);

    if (cachedBytes && meta) {
      return {
        sourceId: request.sourceId,
        pageIndex: request.pageIndex,
        cropRect: request.cropRect ? [...request.cropRect] : null,
        zoomTier: request.zoomTier,
        renderBg: request.renderBg,
        width: meta.width,
        height: meta.height,
        pageWidthPt: meta.pageWidthPt,
        pageHeightPt: meta.pageHeightPt,
        rgba: cachedBytes,
      };
    }

    const inFlightKey = `${docId}\u0000${cacheKeyStr}`;
    const inFlight = this.inFlightTiles.get(inFlightKey);
    if (inFlight) return inFlight;

    const task = (async (): Promise<PdfRenderedTile> => {
      await this.ensureSourceLoaded(docId, request.sourceId);

      let tile: PdfRenderedTile;
      if (this.injectedBackend) {
        tile = await this.injectedBackend.renderPage(request);
      } else {
        const res = await this.sendRpc({ type: 'renderPage', request });
        if (!res.ok || res.type !== 'renderPage') {
          throw new Error('Unexpected response from PDF worker for renderPage');
        }
        tile = {
          ...res.tile,
          rgba: new Uint8Array(res.tile.rgba),
        };
      }

      const stored = this.cache.put(cacheKey, tile.rgba);
      if (stored) {
        this.tileMeta.set(cacheKeyStr, {
          width: tile.width,
          height: tile.height,
          pageWidthPt: tile.pageWidthPt,
          pageHeightPt: tile.pageHeightPt,
        });
      }
      return tile;
    })().finally(() => {
      this.inFlightTiles.delete(inFlightKey);
    });

    this.inFlightTiles.set(inFlightKey, task);
    return task;
  }

  /**
   * Cancel any in-flight `renderViewportRect` request associated with `requestKey`
   * by advancing its generation counter. Superseded responses resolve to `null`.
   */
  cancelViewportRect(requestKey: string): void {
    const next = (this.lodGenerations.get(requestKey) ?? 0) + 1;
    this.lodGenerations.set(requestKey, next);
  }

  /**
   * Render a high-resolution viewport sub-rect bypassing `PdfTileCache`.
   * When `requestKey` is supplied, any superseded call returns `null` so rapid
   * zoom/pan renders never overwrite fresher results.
   */
  async renderViewportRect(
    docId: string,
    request: PdfViewportRectRequest,
    options?: { requestKey?: string }
  ): Promise<PdfRenderedViewportRect | null> {
    if (this.disposed) {
      throw new Error('PdfRendererClient has been disposed');
    }

    const requestKey = options?.requestKey;
    let gen = 0;
    if (requestKey !== undefined) {
      gen = (this.lodGenerations.get(requestKey) ?? 0) + 1;
      this.lodGenerations.set(requestKey, gen);
    }
    const isStale = () =>
      this.disposed || (requestKey !== undefined && this.lodGenerations.get(requestKey) !== gen);

    await this.ensureSourceLoaded(docId, request.sourceId);
    if (isStale()) return null;

    let rect: PdfRenderedViewportRect;
    if (this.injectedBackend) {
      rect = await this.injectedBackend.renderViewportRect(request);
    } else {
      const res = await this.sendRpc({ type: 'renderViewportRect', request });
      if (!res.ok || res.type !== 'renderViewportRect') {
        throw new Error('Unexpected response from PDF worker for renderViewportRect');
      }
      rect = {
        ...res.rect,
        rgba: new Uint8Array(res.rect.rgba),
      };
    }

    if (isStale()) return null;
    return rect;
  }

  /**
   * Extract selectable text spans with PDF-point bounding boxes for a page.
   * Cached per `(docId, sourceId, pageIndex)` until unloaded or disposed.
   */
  async extractTextSpans(
    docId: string,
    sourceId: string,
    pageIndex: number
  ): Promise<PdfTextSpan[]> {
    if (this.disposed) {
      throw new Error('PdfRendererClient has been disposed');
    }

    const textKey = `${docId}\u0000${sourceId}\u0000${pageIndex}`;
    const cached = this.textSpanCache.get(textKey);
    if (cached) return cached;

    const existing = this.inFlightText.get(textKey);
    if (existing) return existing;

    const task = (async (): Promise<PdfTextSpan[]> => {
      await this.ensureSourceLoaded(docId, sourceId);

      let spans: PdfTextSpan[];
      if (this.injectedBackend) {
        spans = await this.injectedBackend.extractTextSpans(sourceId, pageIndex);
      } else {
        const res = await this.sendRpc({ type: 'extractTextSpans', sourceId, pageIndex });
        if (!res.ok || res.type !== 'extractTextSpans') {
          throw new Error('Unexpected response from PDF worker for extractTextSpans');
        }
        spans = res.spans;
      }

      this.textSpanCache.set(textKey, spans);
      return spans;
    })().finally(() => {
      this.inFlightText.delete(textKey);
    });

    this.inFlightText.set(textKey, task);
    return task;
  }

  /** Clear cached tiles and metadata without terminating the worker. */
  clearCache(): void {
    this.cache.clear();
    this.tileMeta.clear();
    this.textSpanCache.clear();
  }

  /** Release a loaded PDF source from the worker and drop its cached spans. */
  unloadSource(docId: string, sourceId: string): void {
    const sk = this.sourceKey(docId, sourceId);
    this.loadedSources.delete(sk);
    this.primedSourceBytes.delete(sk);

    const textPrefix = `${docId}\u0000${sourceId}\u0000`;
    for (const k of Array.from(this.textSpanCache.keys())) {
      if (k.startsWith(textPrefix)) this.textSpanCache.delete(k);
    }

    if (this.injectedBackend) {
      this.injectedBackend.unloadDocument(sourceId);
    } else if (this.worker) {
      void this.sendRpc({ type: 'unloadDocument', sourceId }).catch(() => {
        // Ignore teardown errors.
      });
    }
  }

  /** Terminate the worker, dispose the backend, and drop all cached tiles. */
  dispose(): void {
    this.disposed = true;
    this.cache.dispose();
    this.tileMeta.clear();
    this.textSpanCache.clear();
    this.loadedSources.clear();
    this.loadingSources.clear();
    this.primedSourceBytes.clear();
    this.inFlightTiles.clear();
    this.lodGenerations.clear();
    this.inFlightText.clear();
    this.warmupPromise = null;

    if (this.injectedBackend) {
      this.injectedBackend.dispose();
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const [, entry] of this.pending) {
      entry.reject(new Error('PdfRendererClient disposed'));
    }
    this.pending.clear();
  }
}

let singletonClient: PdfRendererClient | null = null;

/**
 * Lazy singleton `PdfRendererClient` for the app. Calling this does NOT spawn
 * the Web Worker or fetch `pdfium.wasm` until the first PDF render/text request.
 */
export function getPdfRendererClient(): PdfRendererClient {
  if (!singletonClient) {
    singletonClient = new PdfRendererClient();
  }
  return singletonClient;
}
