/**
 * TASK-209 — web document storage facade: the adapter boundary.
 *
 * Native builds keep their `std::fs` paths (Tauri commands → ink-engine io);
 * the web build consumes THIS module. It composes:
 *   - `OpfsClientLike` (RPC to the dedicated OPFS worker) — heavy bytes;
 *   - the IndexedDB catalog — lightweight index only (best effort);
 *   - `navigator.storage.persist()/estimate()` — persistence + quota warnings;
 *   - INKW WAL framing (existing format) — append-only crash-safe entries.
 *
 * Constructible via `createWebDocumentStorage({ client })` for tests; the
 * `webDocumentStorage` singleton wires the real worker client.
 */

import {
  CheckpointResult,
  LoadedWebDocument,
  OPFS_DOC_META_FILE,
  OPFS_PDF_FILE,
  OPFS_PDF_SOURCES_DIR,
  OPFS_STROKES_FILE,
  OPFS_THUMBNAIL_FILE,
  OPFS_TILES_DIR,
  OPFS_WAL_FILE,
  QUOTA_WARN_RATIO,
  StorageEstimateInfo,
  WebCatalogEntry,
  WebDocumentPayload,
  WebStorageError,
  WebStorageInitResult,
  WebStorageLockConflictError,
  WEB_STORAGE_SCHEMA_VERSION,
  parseManifestSeq,
  parsePdfSourceId,
  pageInkRelPath,
  pdfSourceRelPath,
  sanitizeRelPath,
  sanitizeStorageKey,
  snapshotFileName,
} from './types';
import { OpfsClientLike, getOpfsClient, isWebStorageRuntimeSupported } from './opfsClient';
import {
  WalFrame,
  formatWalFrame,
  parseWalFrames,
} from './walFormat';
import { decodeBundle, encodeBundle } from './bundleFormat';
import {
  deleteCatalogEntry,
  getCatalogEntry,
  isCatalogSupported,
  listCatalogEntries,
  putCatalogEntry,
} from './catalog';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface WebDocumentStorageDeps {
  client: OpfsClientLike;
}

export interface SaveDocumentOptions {
  /** Compact the WAL after the checkpoint (default false — explicit compaction). */
  truncateWal?: boolean;
  /**
   * TASK-214 (DESIGN.md §4.2) — whether PDF source bytes ride along with this
   * save. Default `true` (explicit user saves pack `payload.pdf` /
   * `payload.pdfSources`). Recovery checkpoints pass `false`: embedded PDFs
   * live OUTSIDE snapshots/WAL and must never be re-packed on every
   * checkpoint — the stored `sources/pdf/*` files simply stay untouched.
   */
  includeSources?: boolean;
}

function toBytes(value: unknown): Uint8Array {
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return encoder.encode(JSON.stringify(value));
}

function isJsonParsable(bytes: Uint8Array): boolean {
  try {
    JSON.parse(decoder.decode(bytes));
    return true;
  } catch {
    return false;
  }
}

/** Force a tile key under the tiles/ directory with safe segments. */
function normalizeTileRelPath(key: string): string {
  let rel = key.replace(/^\.?\/*/, '');
  if (rel.startsWith(`${OPFS_TILES_DIR}/`)) {
    rel = rel.slice(OPFS_TILES_DIR.length + 1);
  }
  const safe = sanitizeRelPath(rel);
  if (!safe) {
    throw new WebStorageError('INTERNAL', `unsafe tile path: ${key}`);
  }
  return `${OPFS_TILES_DIR}/${safe}`;
}

interface NavigatorStorageApiLike {
  persist?: () => Promise<boolean>;
  estimate?: () => Promise<{ usage?: number; quota?: number }>;
}

function getNavigatorStorage(): NavigatorStorageApiLike | null {
  const nav = (globalThis as { navigator?: { storage?: NavigatorStorageApiLike } })
    .navigator;
  return nav?.storage ?? null;
}

export class WebDocumentStorage {
  private deps: WebDocumentStorageDeps;
  private persistenceRequested = false;

  constructor(deps: WebDocumentStorageDeps) {
    this.deps = deps;
  }

  // ---- capability / persistence / quota ----

  isSupported(): boolean {
    return isWebStorageRuntimeSupported();
  }

  /**
   * Request persistent storage (called on initialization and lazily on the
   * first write) and surface the quota estimate.
   */
  async init(): Promise<WebStorageInitResult> {
    const persisted = await this.requestPersistence();
    const estimate = await this.getEstimate();
    return { supported: this.isSupported(), persisted, estimate };
  }

  /** navigator.storage.persist() — idempotent, fire-safe. */
  async requestPersistence(): Promise<boolean> {
    if (this.persistenceRequested) return true;
    const storage = getNavigatorStorage();
    if (!storage || typeof storage.persist !== 'function') return false;
    this.persistenceRequested = true;
    try {
      return await storage.persist();
    } catch {
      return false;
    }
  }

  /** navigator.storage.estimate() with the quota-warning flag. */
  async getEstimate(): Promise<StorageEstimateInfo | null> {
    const storage = getNavigatorStorage();
    if (!storage || typeof storage.estimate !== 'function') return null;
    try {
      const est = await storage.estimate();
      const usage = est.usage ?? 0;
      const quota = est.quota ?? 0;
      return {
        usage,
        quota,
        warn: quota > 0 && usage / quota >= QUOTA_WARN_RATIO,
      };
    } catch {
      return null;
    }
  }

  // ---- catalog (best-effort index; OPFS bytes are the source of truth) ----

  async listDocuments(): Promise<WebCatalogEntry[]> {
    if (!isCatalogSupported()) return [];
    try {
      return await listCatalogEntries();
    } catch (err) {
      console.warn('[webStorage] catalog list failed:', err);
      return [];
    }
  }

  async getDocument(docId: string): Promise<WebCatalogEntry | null> {
    if (!isCatalogSupported()) return null;
    try {
      return await getCatalogEntry(docId);
    } catch (err) {
      console.warn('[webStorage] catalog get failed:', err);
      return null;
    }
  }

  private async safePutCatalogEntry(entry: WebCatalogEntry): Promise<void> {
    if (!isCatalogSupported()) return;
    try {
      await putCatalogEntry(entry);
    } catch (err) {
      console.warn('[webStorage] catalog put failed (OPFS bytes are safe):', err);
    }
  }

  private async safeDeleteCatalogEntry(docId: string): Promise<void> {
    if (!isCatalogSupported()) return;
    try {
      await deleteCatalogEntry(docId);
    } catch (err) {
      console.warn('[webStorage] catalog delete failed:', err);
    }
  }

  // ---- document save / load ----

  /**
   * Persist a document bundle: side data first (strokes/tiles/PDF sources/
   * thumbnail), then the atomic checkpoint (manifest file + pointer swap),
   * then the catalog index entry. Also fires the one-time persistence
   * request. PDF source bytes are skipped when `opts.includeSources === false`
   * (TASK-214 recovery checkpoints).
   */
  async saveDocument(
    docId: string,
    payload: WebDocumentPayload,
    opts: SaveDocumentOptions = {}
  ): Promise<CheckpointResult> {
    void this.requestPersistence();
    const client = this.deps.client;
    const key = sanitizeStorageKey(docId);

    // Display metadata travels WITH the document (doc-meta.json) so raw bundle
    // export/import survives a cleared IndexedDB catalog.
    const existing = await this.getDocument(key);
    const resolvedTitle = payload.title ?? existing?.title ?? key;
    const resolvedMeta = payload.meta ?? existing?.meta ?? null;

    // 1. Side data — durable BEFORE the pointer flip.
    await client.writeFile(
      key,
      OPFS_DOC_META_FILE,
      encoder.encode(
        JSON.stringify({
          title: resolvedTitle,
          meta: resolvedMeta,
          schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
        })
      )
    );
    if (payload.strokes !== undefined && payload.strokes !== null) {
      await client.writeFile(key, OPFS_STROKES_FILE, toBytes(payload.strokes));
    }
    if (payload.tiles) {
      for (const [tileKey, bytes] of Object.entries(payload.tiles)) {
        await client.writeFile(key, normalizeTileRelPath(tileKey), bytes);
      }
    }
    // TASK-214 (DESIGN.md §4.2) — PDF source bytes ride explicit saves only.
    // Recovery checkpoints pass `includeSources: false` so large embedded
    // PDFs are never re-packed per checkpoint; the stored sources/pdf/* files
    // (and the legacy source.pdf) simply stay untouched across checkpoints.
    const includeSources = opts.includeSources !== false;
    if (includeSources && payload.pdf) {
      await client.writeFile(key, OPFS_PDF_FILE, payload.pdf);
    }
    if (includeSources && payload.pdfSources) {
      for (const [sourceId, bytes] of Object.entries(payload.pdfSources)) {
        await client.writeFile(key, pdfSourceRelPath(sourceId), bytes);
      }
    }
    if (payload.thumbnail) {
      await client.writeFile(key, OPFS_THUMBNAIL_FILE, payload.thumbnail);
    }

    // 2. Atomic checkpoint — manifest file + CURRENT pointer swap (+ optional WAL compaction).
    //    TASK-210 — the `.ink` raster snapshot rides the SAME commit point: it is
    //    written as a generation-numbered snapshot file at this seq, referenced by
    //    the pointer, and compacted together with the manifest (never independent).
    const manifestBytes = toBytes(payload.manifest);
    const result = await client.checkpoint(key, {
      manifestBytes,
      snapshotBytes: payload.inkBytes ?? null,
      truncateWal: opts.truncateWal === true,
    });

    // 3. Catalog index (best effort).
    await this.safePutCatalogEntry({
      docId: key,
      title: resolvedTitle,
      updatedAt: result.updatedAt,
      schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
      thumbnail: payload.thumbnail ?? existing?.thumbnail ?? null,
      meta: resolvedMeta,
    });

    return result;
  }

  /**
   * Load a stored document. Resolves the manifest via the CURRENT pointer;
   * when the pointer is missing or torn (crash mid-swap), falls back to the
   * newest manifest file that actually parses. Returns null when no document
   * exists for `docId`.
   */
  async loadDocument(docId: string): Promise<LoadedWebDocument | null> {
    const client = this.deps.client;
    const key = sanitizeStorageKey(docId);
    const files = await client.listFiles(key);
    if (files.length === 0) return null;

    // Manifest resolution: pointer first, fallback scan second.
    let manifestFile: string | null = null;
    let manifestBytes: Uint8Array | null = null;
    const pointer = await client.readPointer(key);
    if (pointer?.manifest && files.includes(pointer.manifest)) {
      const bytes = await client.readFile(key, pointer.manifest);
      if (bytes && isJsonParsable(bytes)) {
        manifestFile = pointer.manifest;
        manifestBytes = bytes;
      }
    }
    if (!manifestBytes) {
      const candidates = files
        .map((f) => ({ name: f, seq: parseManifestSeq(f) }))
        .filter((c): c is { name: string; seq: number } => c.seq !== null)
        .sort((a, b) => b.seq - a.seq);
      for (const candidate of candidates) {
        const bytes = await client.readFile(key, candidate.name);
        if (bytes && isJsonParsable(bytes)) {
          manifestFile = candidate.name;
          manifestBytes = bytes;
          break;
        }
      }
    }
    if (!manifestBytes || !manifestFile) return null;

    const manifest = JSON.parse(decoder.decode(manifestBytes)) as unknown;

    const strokesBytes = await client.readFile(key, OPFS_STROKES_FILE);
    let strokes: unknown = null;
    if (strokesBytes && strokesBytes.byteLength > 0) {
      try {
        strokes = JSON.parse(decoder.decode(strokesBytes));
      } catch {
        strokes = null;
      }
    }

    const tiles: Record<string, Uint8Array> = {};
    const tilePrefix = `${OPFS_TILES_DIR}/`;
    for (const rel of files) {
      if (!rel.startsWith(tilePrefix)) continue;
      const bytes = await client.readFile(key, rel);
      if (bytes) tiles[rel] = bytes;
    }

    // TASK-214 — multi-source PDFs: `sources/pdf/<sourceId>.pdf` → size map.
    // The bytes are deliberately NOT loaded here: source PDFs stay byte-range
    // readable via readPdfRange(docId, …, sourceId) (DESIGN.md §4.5), so a
    // load never materializes large embedded PDFs in RAM.
    const pdfSources: Record<string, number> = {};
    const pdfSourcesPrefix = `${OPFS_PDF_SOURCES_DIR}/`;
    for (const rel of files) {
      if (!rel.startsWith(pdfSourcesPrefix)) continue;
      const sourceId = parsePdfSourceId(rel);
      if (!sourceId) continue;
      const size = await client.fileSize(key, rel);
      if (size !== null && size > 0) pdfSources[sourceId] = size;
    }
    const legacyPdfSize = await client.fileSize(key, OPFS_PDF_FILE);
    let walFrameCount = 0;
    let walCorruptedTail = false;
    const walBytes = await client.readFile(key, OPFS_WAL_FILE);
    if (walBytes && walBytes.byteLength > 0) {
      const parsed = parseWalFrames(walBytes);
      walFrameCount = parsed.validFrames.length;
      walCorruptedTail = parsed.corruptedTail;
    }

    // TASK-210 — resolve the `.ink` raster snapshot paired with the resolved
    // manifest. The checkpoint writes snapshot-NNNNNN.ink at the SAME seq as
    // manifest-NNNNNN.json, so prefer the pointer's explicit reference and fall
    // back to deriving the name from the manifest's generation seq (covers the
    // fallback-scan path where the pointer was torn/corrupt).
    let snapshotFile: string | null = null;
    if (pointer?.snapshot && files.includes(pointer.snapshot)) {
      snapshotFile = pointer.snapshot;
    } else {
      const manifestSeq = parseManifestSeq(manifestFile);
      if (manifestSeq !== null) {
        const derived = snapshotFileName(manifestSeq);
        if (files.includes(derived)) snapshotFile = derived;
      }
    }
    let inkBytes: Uint8Array | null = null;
    if (snapshotFile) {
      const snapBytes = await client.readFile(key, snapshotFile);
      if (snapBytes && snapBytes.byteLength > 0) {
        inkBytes = snapBytes;
      } else {
        snapshotFile = null; // referenced file missing/empty → treat as no snapshot
      }
    }

    return {
      docId: key,
      manifest,
      manifestFile,
      strokes,
      tiles,
      inkBytes,
      snapshotFile,
      hasPdf: legacyPdfSize !== null && legacyPdfSize > 0,
      pdfSize: legacyPdfSize ?? 0,
      pdfSources,
      walFrameCount,
      walCorruptedTail,
    };
  }

  async deleteDocument(docId: string): Promise<void> {
    const key = sanitizeStorageKey(docId);
    // Throws WebStorageLockConflictError when another tab holds the document.
    await this.deps.client.deleteDoc(key);
    await this.safeDeleteCatalogEntry(key);
  }

  /**
   * TASK-210 — rename a stored document: update `doc-meta.json` (the title that
   * travels WITH the document) and the IndexedDB catalog entry so both stay in
   * sync. No checkpoint/seq change — a rename is display metadata only, not a
   * document-content commit. Throws WebStorageLockConflictError when another
   * tab holds the document's write lock (surfaced, never a silent crash).
   */
  async renameDocument(docId: string, title: string): Promise<void> {
    const key = sanitizeStorageKey(docId);
    const existing = await this.getDocument(key);
    const resolvedTitle = title.trim() || existing?.title || key;
    const resolvedMeta = existing?.meta ?? null;
    await this.deps.client.writeFile(
      key,
      OPFS_DOC_META_FILE,
      encoder.encode(
        JSON.stringify({
          title: resolvedTitle,
          meta: resolvedMeta,
          schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
        })
      )
    );
    await this.safePutCatalogEntry({
      docId: key,
      title: resolvedTitle,
      updatedAt: Date.now(),
      schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
      thumbnail: existing?.thumbnail ?? null,
      meta: resolvedMeta,
    });
  }

  /** Release this tab's write session (lock + sync handles) for a document. */
  async closeDocument(docId: string): Promise<void> {
    await this.deps.client.closeDoc(sanitizeStorageKey(docId));
  }

  // ---- TASK-214 — notebook round-trip metadata + Page-1 thumbnail ----

  /**
   * Read `doc-meta.json` (the display-metadata carrier that travels WITH the
   * document). Returns `{ title, meta }` or `null` when absent/unparsable.
   * The notebook model rides `meta` (see webStorage/notebookMeta.ts), so the
   * reopen path can restore a multi-page document even when the catalog was
   * wiped (cleared site data) — OPFS bytes are the source of truth.
   */
  async readDocumentMeta(
    docId: string
  ): Promise<{ title: string; meta: Record<string, unknown> | null } | null> {
    const bytes = await this.deps.client.readFile(
      sanitizeStorageKey(docId),
      OPFS_DOC_META_FILE
    );
    if (!bytes || bytes.byteLength === 0) return null;
    try {
      const parsed = JSON.parse(decoder.decode(bytes)) as {
        title?: unknown;
        meta?: unknown;
      };
      const title = typeof parsed.title === 'string' ? parsed.title : '';
      const meta =
        parsed.meta && typeof parsed.meta === 'object'
          ? (parsed.meta as Record<string, unknown>)
          : null;
      return { title, meta };
    } catch {
      return null;
    }
  }

  /**
   * Standalone Page-1 thumbnail write: `thumbnail.png` + catalog entry
   * (title/meta preserved). Used by the fire-and-forget PDF-notebook creation
   * path, which runs before any checkpoint exists. Requires the document
   * write lock like every other write path (callers treat failures as
   * best-effort — the next save re-derives the thumbnail).
   */
  async saveThumbnail(docId: string, bytes: Uint8Array): Promise<void> {
    const key = sanitizeStorageKey(docId);
    if (!bytes || bytes.byteLength === 0) return;
    await this.deps.client.writeFile(key, OPFS_THUMBNAIL_FILE, bytes);
    const existing = await this.getDocument(key);
    await this.safePutCatalogEntry({
      docId: key,
      title: existing?.title ?? key,
      updatedAt: existing?.updatedAt ?? Date.now(),
      schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
      thumbnail: bytes,
      meta: existing?.meta ?? null,
    });
  }

  /** Read the stored Page-1 thumbnail (`thumbnail.png`); null when absent. */
  async readThumbnail(docId: string): Promise<Uint8Array | null> {
    return this.deps.client.readFile(sanitizeStorageKey(docId), OPFS_THUMBNAIL_FILE);
  }

  // ---- PDF byte-range access (legacy source.pdf + TASK-214 multi-source) ----

  /**
   * Byte-range read of a stored PDF. Without `sourceId` this targets the
   * LEGACY `source.pdf`; with a `sourceId` it targets
   * `sources/pdf/<sourceId>.pdf` (TASK-214). The underlying worker read keeps
   * the TASK-210 degraded-read fallback: when another tab holds the document
   * write lock, the range is materialized via async `File.slice()` instead of
   * crashing on a second sync-access-handle opener.
   */
  async readPdfRange(
    docId: string,
    offset: number,
    length: number,
    sourceId?: string
  ): Promise<Uint8Array | null> {
    return this.deps.client.readRange(
      sanitizeStorageKey(docId),
      sourceId ? pdfSourceRelPath(sourceId) : OPFS_PDF_FILE,
      offset,
      length
    );
  }

  /**
   * Whole-file PDF write. Without `sourceId` this targets the LEGACY
   * `source.pdf`; with a `sourceId` it targets `sources/pdf/<sourceId>.pdf`.
   * Large files should prefer the chunked ingest path (`appendPdfSource`
   * per `File.slice()` chunk, see services/pdfIngest.ts) over materializing
   * the whole PDF in RAM.
   */
  async writePdf(docId: string, bytes: Uint8Array, sourceId?: string): Promise<void> {
    await this.deps.client.writeFile(
      sanitizeStorageKey(docId),
      sourceId ? pdfSourceRelPath(sourceId) : OPFS_PDF_FILE,
      bytes
    );
  }

  /** PDF byte size. Without `sourceId`: LEGACY `source.pdf`; else per-source. */
  async getPdfSize(docId: string, sourceId?: string): Promise<number | null> {
    return this.deps.client.fileSize(
      sanitizeStorageKey(docId),
      sourceId ? pdfSourceRelPath(sourceId) : OPFS_PDF_FILE
    );
  }

  /**
   * TASK-214 — read a whole multi-source PDF (`sources/pdf/<sourceId>.pdf`).
   * Built on the same byte-range path as {@link readPdfRange}, so the TASK-210
   * degraded-read fallback (async `File.slice` while another tab holds the
   * write lock) is preserved. Returns `null` when the source does not exist
   * or is empty — callers treat that as "unknown source".
   */
  async readPdfSourceBytes(docId: string, sourceId: string): Promise<Uint8Array | null> {
    const size = await this.getPdfSize(docId, sourceId);
    if (size === null || size <= 0) return null;
    return this.readPdfRange(docId, 0, size, sourceId);
  }

  /**
   * TASK-214 — append one chunk of a multi-source PDF at EOF (chunked
   * `File.slice` ingest, TASK-210 pattern). Creates the file when absent;
   * requires the document write lock (surfaces WebStorageLockConflictError
   * like every other write path). `flush` defaults to true so a crash mid-
   * ingest leaves the chunks written so far durable.
   */
  async appendPdfSource(
    docId: string,
    sourceId: string,
    chunk: Uint8Array,
    flush = true
  ): Promise<number> {
    return this.deps.client.appendBytes(
      sanitizeStorageKey(docId),
      pdfSourceRelPath(sourceId),
      chunk,
      flush
    );
  }

  /**
   * TASK-214 — truncate a multi-source PDF back to zero bytes (fresh-ingest
   * reset). No-op when the source file does not exist yet. Requires the
   * document write lock.
   */
  async truncatePdfSource(docId: string, sourceId: string): Promise<void> {
    await this.deps.client.truncateFile(
      sanitizeStorageKey(docId),
      pdfSourceRelPath(sourceId),
      0
    );
  }

  /**
   * TASK-214 — list the stored multi-source PDFs of a document:
   * sourceId → byte size (async read path; works without the write lock).
   * The legacy `source.pdf` is NOT included — check `hasPdf`/`getPdfSize`.
   */
  async listPdfSources(docId: string): Promise<Record<string, number>> {
    const key = sanitizeStorageKey(docId);
    const files = await this.deps.client.listFiles(key);
    const out: Record<string, number> = {};
    const prefix = `${OPFS_PDF_SOURCES_DIR}/`;
    for (const rel of files) {
      if (!rel.startsWith(prefix)) continue;
      const sourceId = parsePdfSourceId(rel);
      if (!sourceId) continue;
      const size = await this.deps.client.fileSize(key, rel);
      if (size !== null && size > 0) out[sourceId] = size;
    }
    return out;
  }

  // ---- TASK-214 per-page ink snapshots (notebook page switching) ----

  /**
   * Write one notebook page's serialized `.ink` snapshot (engine
   * serialize_ink bytes: dimensions + layers + PdfLinked meta). Page
   * switching persists the outgoing page here and restores the incoming
   * page from it — see utils/notebookPageSwitch.ts. Requires the document
   * write lock like every other write path.
   */
  async writePageInk(docId: string, pageId: string, bytes: Uint8Array): Promise<void> {
    await this.deps.client.writeFile(
      sanitizeStorageKey(docId),
      pageInkRelPath(pageId),
      bytes
    );
  }

  /**
   * Read a page's ink snapshot. Returns `null` when the page was never
   * visited (no snapshot stored) — callers treat that as "fresh blank
   * page at the page meta's dimensions".
   */
  async readPageInk(docId: string, pageId: string): Promise<Uint8Array | null> {
    return this.deps.client.readFile(
      sanitizeStorageKey(docId),
      pageInkRelPath(pageId)
    );
  }

  // ---- recovery WAL (existing INKW framing; explicit flush per append) ----

  async appendWalEntry(docId: string, entryType: number, payload: Uint8Array): Promise<void> {
    const frame = formatWalFrame(entryType, payload);
    await this.deps.client.appendBytes(
      sanitizeStorageKey(docId),
      OPFS_WAL_FILE,
      frame,
      true // explicit flush — crash-safe append
    );
  }

  async flushWal(docId: string): Promise<void> {
    await this.deps.client.flushFile(sanitizeStorageKey(docId), OPFS_WAL_FILE);
  }

  async readWalFrames(
    docId: string
  ): Promise<{ validFrames: WalFrame[]; corruptedTail: boolean }> {
    const bytes = await this.deps.client.readFile(
      sanitizeStorageKey(docId),
      OPFS_WAL_FILE
    );
    if (!bytes || bytes.byteLength === 0) {
      return { validFrames: [], corruptedTail: false };
    }
    return parseWalFrames(bytes);
  }

  async truncateWal(docId: string): Promise<void> {
    await this.deps.client.truncateFile(sanitizeStorageKey(docId), OPFS_WAL_FILE, 0);
  }

  // ---- raw backup export / import (escape hatch) ----

  /** Serialize the whole document directory into a single INKB bundle. */
  async exportBundle(docId: string): Promise<Uint8Array> {
    const key = sanitizeStorageKey(docId);
    const files = await this.deps.client.exportDocFiles(key);
    if (Object.keys(files).length === 0) {
      throw new WebStorageError('NOT_FOUND', `no stored document: ${docId}`);
    }
    return encodeBundle(key, files);
  }

  /**
   * Import a bundle (replaces any existing copy of the target docId).
   * Returns the docId the bundle was stored under.
   */
  async importBundle(bytes: Uint8Array, targetDocId?: string): Promise<string> {
    const { docId, files } = decodeBundle(bytes);
    const key =
      targetDocId && targetDocId.trim().length > 0
        ? sanitizeStorageKey(targetDocId)
        : sanitizeStorageKey(docId);
    // Replaces an existing copy; surfaces LOCK_CONFLICT when it is open elsewhere.
    await this.deps.client.deleteDoc(key);
    await this.deps.client.importDocFiles(key, files);

    // Display metadata travels inside the bundle (doc-meta.json) — the catalog
    // may have been wiped (cleared site data), so rebuild the entry from it.
    let title = docId;
    let meta: Record<string, unknown> | null = null;
    const metaBytes = files[OPFS_DOC_META_FILE];
    if (metaBytes && metaBytes.byteLength > 0) {
      try {
        const parsed = JSON.parse(decoder.decode(metaBytes)) as {
          title?: string;
          meta?: Record<string, unknown> | null;
        };
        if (typeof parsed.title === 'string' && parsed.title) title = parsed.title;
        meta = parsed.meta ?? null;
      } catch {
        // keep the docId fallback
      }
    }

    const pointer = await this.deps.client.readPointer(key);
    await this.safePutCatalogEntry({
      docId: key,
      title,
      updatedAt: pointer?.updatedAt ?? Date.now(),
      schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
      thumbnail: files[OPFS_THUMBNAIL_FILE] ?? null,
      meta,
    });
    return key;
  }
}

/** Default singleton wired to the real OPFS worker client. */
export const webDocumentStorage = new WebDocumentStorage({
  client: getOpfsClient(),
});

/** Test/alternative-runtime factory (inject a fake client). */
export function createWebDocumentStorage(deps: WebDocumentStorageDeps): WebDocumentStorage {
  return new WebDocumentStorage(deps);
}

export { WebStorageLockConflictError };
