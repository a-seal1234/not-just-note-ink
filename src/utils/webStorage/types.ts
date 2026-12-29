/**
 * TASK-209 — web storage adapter: shared types, constants and error taxonomy.
 *
 * The adapter is the web-build boundary of the storage layer:
 *   - native builds (Tauri desktop/Android) keep their `std::fs` paths in
 *     `crates/ink-engine` untouched;
 *   - the web build persists through this module: a lightweight IndexedDB
 *     catalog (index only) + heavy per-document bytes in OPFS, served by a
 *     dedicated worker (`src/workers/opfs-storage.worker.ts`).
 *
 * Per-document OPFS layout (under `<root>/inkstudio/docs/<docId>/`):
 *   CURRENT                 pointer file {"schemaVersion","manifest","seq","updatedAt"}
 *   manifest-NNNNNN.json    ink-v2 document manifest JSON (existing schema, opaque bytes)
 *   doc-meta.json           {"title","meta","schemaVersion"} — display metadata that
 *                           travels WITH the document (survives bundle export/import)
 *   strokes.json            vector strokes JSON (existing format)
 *   tiles/<key>.bin         raster tile records (existing binary tile format)
 *   source.pdf              LEGACY single-source PDF bytes (TASK-214 transition:
 *                           still read/written for docs saved before multi-source;
 *                           new ingests go to sources/pdf/<sourceId>.pdf)
 *   sources/pdf/<sourceId>.pdf
 *                           TASK-214 — multi-source ingested PDFs (byte-range
 *                           readable; OUTSIDE snapshots/WAL per DESIGN.md §4.1)
 *   wal.bin                 append-only INKW recovery frames (existing WAL format)
 *   thumbnail.png           optional preview for the catalog
 *
 * OPFS has no atomic rename, so checkpoints are pointer swaps: the new
 * manifest is written to its own file first, flushed, and only then does the
 * CURRENT pointer flip to reference it. A crash before the flip leaves the
 * previous pointer valid; a crash mid-manifest-write leaves an unreferenced
 * partial file that the load-time fallback scan skips.
 */

/** Bumped only when the on-disk layout/schema changes incompatibly. */
export const WEB_STORAGE_SCHEMA_VERSION = 1;

// ---- IndexedDB catalog (lightweight index only — never heavy bytes) ----
export const WEB_STORAGE_DB_NAME = 'InkStudioWebDocsDB';
export const WEB_STORAGE_DB_VERSION = 1;
export const WEB_STORAGE_STORE_NAME = 'documents';

// ---- OPFS layout ----
/** Namespace under the OPFS root so we never collide with other origins' data. */
export const OPFS_NAMESPACE_DIR = 'inkstudio';
export const OPFS_DOCS_DIR = 'docs';
export const OPFS_POINTER_FILE = 'CURRENT';
export const OPFS_MANIFEST_PREFIX = 'manifest-';
/**
 * TASK-210 — generation-numbered `.ink` v2 ZIP raster snapshot. Tied into the
 * SAME `CURRENT` pointer commit point as the manifest (written + flushed at the
 * checkpoint seq, referenced by the pointer, compacted together) so an abrupt
 * tab close can never leave a half-updated raster independent of the WAL/seq.
 */
export const OPFS_SNAPSHOT_PREFIX = 'snapshot-';
export const OPFS_SNAPSHOT_EXT = '.ink';
export const OPFS_DOC_META_FILE = 'doc-meta.json';
export const OPFS_STROKES_FILE = 'strokes.json';
export const OPFS_TILES_DIR = 'tiles';
/**
 * LEGACY single-source PDF file (pre-TASK-214 documents). Kept readable AND
 * writable during the transition: `payload.pdf` / `writePdf(docId, bytes)`
 * without a sourceId still target this file. New ingests use
 * `sources/pdf/<sourceId>.pdf` (see `pdfSourceRelPath`).
 */
export const OPFS_PDF_FILE = 'source.pdf';
/** TASK-214 — multi-source PDF storage root: `sources/pdf/<sourceId>.pdf`. */
export const OPFS_SOURCES_DIR = 'sources';
export const OPFS_PDF_SOURCES_DIR = 'sources/pdf';
/**
 * TASK-214 — per-page ink snapshots for notebook page switching:
 * `pages/<pageId>.ink` (engine serialize_ink bytes of one page's state).
 */
export const OPFS_PAGES_DIR = 'pages';
export const OPFS_WAL_FILE = 'wal.bin';
export const OPFS_THUMBNAIL_FILE = 'thumbnail.png';

/** Quota warning threshold: usage/quota >= this ratio surfaces a warning. */
export const QUOTA_WARN_RATIO = 0.8;

export interface WebCatalogEntry {
  docId: string;
  title: string;
  updatedAt: number;
  schemaVersion: number;
  /** Preview bytes (PNG). Small — the catalog stays index-only otherwise. */
  thumbnail?: Uint8Array | null;
  meta?: Record<string, unknown> | null;
}

/** Caller-provided document bytes for one save. Formats are NOT redesigned here. */
export interface WebDocumentPayload {
  title?: string;
  /** ink-v2 manifest object (or a pre-serialized JSON string). */
  manifest: unknown;
  /** Vector strokes JSON (existing VectorStroke format). */
  strokes?: unknown | null;
  /** Raster tile records: key like 'layer1/0_0.bin' → existing tile binary bytes. */
  tiles?: Record<string, Uint8Array> | null;
  /**
   * LEGACY single-source PDF bytes (stored as `source.pdf`, byte-range
   * readable). Kept for transition compatibility with pre-TASK-214 documents;
   * new ingests should use `pdfSources` instead.
   */
  pdf?: Uint8Array | null;
  /**
   * TASK-214 — multi-source PDFs keyed by `sourceId` (the `sources[].id` of
   * the noteink manifest). Each entry is written to
   * `sources/pdf/<sourceId>.pdf` and stays byte-range readable; source bytes
   * live OUTSIDE snapshots/WAL (DESIGN.md §4.1). Skipped entirely when the
   * save options carry `includeSources: false` (recovery checkpoints).
   */
  pdfSources?: Record<string, Uint8Array> | null;
  /**
   * TASK-210 — `.ink` v2 ZIP raster snapshot (opaque bytes from the engine's
   * `serialize_ink` binding). When present it is written as a generation-numbered
   * `snapshot-NNNNNN.ink` file tied into the SAME `CURRENT` pointer commit point
   * as the manifest, so raster + WAL stay consistent across a crash.
   */
  inkBytes?: Uint8Array | null;
  /** Optional preview stored as thumbnail.png + catalog entry. */
  thumbnail?: Uint8Array | null;
  meta?: Record<string, unknown> | null;
}

export interface LoadedWebDocument {
  docId: string;
  manifest: unknown;
  /** Which manifest file the load resolved to (pointer or fallback scan). */
  manifestFile: string;
  strokes: unknown;
  tiles: Record<string, Uint8Array>;
  /** TASK-210 — `.ink` raster snapshot bytes (null when none was checkpointed). */
  inkBytes: Uint8Array | null;
  /** TASK-210 — which snapshot file the pointer resolves to (null when none). */
  snapshotFile: string | null;
  /**
   * LEGACY single-source PDF (`source.pdf`) presence — kept for transition
   * compatibility. For multi-source documents check `pdfSources` instead.
   */
  hasPdf: boolean;
  pdfSize: number;
  /**
   * TASK-214 — multi-source PDFs: sourceId → byte size. The bytes are NOT
   * loaded here (they stay byte-range readable via `readPdfRange(docId, …,
   * sourceId)`); an entry exists iff `sources/pdf/<sourceId>.pdf` is stored.
   */
  pdfSources: Record<string, number>;
  /** Uncheckpointed WAL frames pending replay by the consumer. */
  walFrameCount: number;
  walCorruptedTail: boolean;
}

export interface StorageEstimateInfo {
  usage: number;
  quota: number;
  warn: boolean;
}

export interface WebStorageInitResult {
  supported: boolean;
  persisted: boolean;
  estimate: StorageEstimateInfo | null;
}

/** CURRENT pointer file contents. */
export interface StoragePointer {
  schemaVersion: number;
  manifest: string;
  /**
   * TASK-210 — generation-numbered `.ink` snapshot referenced by this commit.
   * Optional (absent/null when the checkpoint carried no raster snapshot).
   */
  snapshot?: string | null;
  seq: number;
  updatedAt: number;
}

export interface CheckpointResult {
  manifestFile: string;
  /** TASK-210 — snapshot file written at this seq (null when none provided). */
  snapshotFile: string | null;
  seq: number;
  updatedAt: number;
}

export type WebStorageErrorCode =
  | 'UNSUPPORTED'
  | 'LOCK_CONFLICT'
  | 'NOT_FOUND'
  | 'CORRUPT'
  | 'QUOTA'
  | 'INTERNAL';

export class WebStorageError extends Error {
  readonly code: WebStorageErrorCode;

  constructor(code: WebStorageErrorCode, message: string) {
    super(message);
    this.name = 'WebStorageError';
    this.code = code;
  }
}

/**
 * Another tab/worker holds the OPFS write lock (Web Locks) for this document.
 * Callers degrade gracefully (read-only mode, "open in another tab" notice)
 * instead of crashing with NoModificationAllowedError from a second
 * createSyncAccessHandle() opener.
 */
export class WebStorageLockConflictError extends WebStorageError {
  constructor(message = 'Document is open in another tab (OPFS write lock held)') {
    super('LOCK_CONFLICT', message);
    this.name = 'WebStorageLockConflictError';
  }
}

/** OPFS/directory-name-safe key (mirrors the .ink ZIP key sanitization rules). */
export function sanitizeStorageKey(raw: string): string {
  let base = String(raw ?? '').replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!base || base === '.' || base === '..') {
    base = 'document';
  }
  base = base.replace(/\.{2,}/g, '_');
  return base.slice(0, 120);
}

/** Safe relative path inside a document directory (no traversal segments). */
export function isSafeRelPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) {
    return false;
  }
  return relPath
    .split('/')
    .every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/** Sanitize every segment of a relative path; returns null when unusable. */
export function sanitizeRelPath(relPath: string): string | null {
  if (!isSafeRelPath(relPath)) return null;
  const segments = relPath.split('/').map((seg) => sanitizeStorageKey(seg));
  if (segments.some((seg) => !seg)) return null;
  return segments.join('/');
}

/**
 * TASK-214 — file name of a multi-source PDF: `<sourceId>.pdf` with the
 * sourceId sanitized through the same rules as docIds/keys. Throws for an
 * empty sourceId (a source must be identifiable in `manifest.sources[]`).
 */
export function pdfSourceFileName(sourceId: string): string {
  const trimmed = String(sourceId ?? '').trim();
  if (!trimmed) {
    throw new WebStorageError('INTERNAL', 'pdf sourceId is required');
  }
  return `${sanitizeStorageKey(trimmed)}.pdf`;
}

/**
 * TASK-214 — relative path of a multi-source PDF inside a document
 * directory: `sources/pdf/<sourceId>.pdf` (DESIGN.md §4.1). Mirrors the
 * `.noteink` ZIP entry path (`noteinkSourcePdfPath` in utils/notebookModel).
 */
export function pdfSourceRelPath(sourceId: string): string {
  return `${OPFS_PDF_SOURCES_DIR}/${pdfSourceFileName(sourceId)}`;
}

/**
 * TASK-214 — relative path of one notebook page's ink snapshot inside a
 * document directory: `pages/<sanitized pageId>.ink`.
 */
export function pageInkRelPath(pageId: string): string {
  return `${OPFS_PAGES_DIR}/${sanitizeStorageKey(pageId)}.ink`;
}

/**
 * TASK-214 — inverse of {@link pdfSourceRelPath}: extract the stored
 * (sanitized) sourceId from a `sources/pdf/<sourceId>.pdf` relative path.
 * Returns null for anything else (other dirs, nested paths, wrong ext).
 */
export function parsePdfSourceId(relPath: string): string | null {
  const prefix = `${OPFS_PDF_SOURCES_DIR}/`;
  if (!relPath.startsWith(prefix) || !relPath.endsWith('.pdf')) return null;
  const sourceId = relPath.slice(prefix.length, -'.pdf'.length);
  if (!sourceId || sourceId.includes('/')) return null;
  return sourceId;
}

export function manifestFileName(seq: number): string {
  return `${OPFS_MANIFEST_PREFIX}${String(seq).padStart(6, '0')}.json`;
}

/** TASK-210 — generation-numbered `.ink` snapshot file name for a seq. */
export function snapshotFileName(seq: number): string {
  return `${OPFS_SNAPSHOT_PREFIX}${String(seq).padStart(6, '0')}${OPFS_SNAPSHOT_EXT}`;
}

/** Extract the sequence number from a manifest file name (null when not one). */
export function parseManifestSeq(fileName: string): number | null {
  if (!fileName.startsWith(OPFS_MANIFEST_PREFIX) || !fileName.endsWith('.json')) {
    return null;
  }
  const seq = parseInt(fileName.slice(OPFS_MANIFEST_PREFIX.length, -'.json'.length), 10);
  return Number.isFinite(seq) ? seq : null;
}

/** TASK-210 — extract the seq from a `.ink` snapshot file name (null when not one). */
export function parseSnapshotSeq(fileName: string): number | null {
  if (!fileName.startsWith(OPFS_SNAPSHOT_PREFIX) || !fileName.endsWith(OPFS_SNAPSHOT_EXT)) {
    return null;
  }
  const seq = parseInt(fileName.slice(OPFS_SNAPSHOT_PREFIX.length, -OPFS_SNAPSHOT_EXT.length), 10);
  return Number.isFinite(seq) ? seq : null;
}
