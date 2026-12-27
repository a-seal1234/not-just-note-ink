/**
 * TASK-209 — OPFS document store core.
 *
 * Runs inside the dedicated storage worker (`src/workers/opfs-storage.worker.ts`)
 * but is written against narrow structural handle interfaces + injected deps so
 * it is unit-testable on Node with in-memory fakes (no Worker/OPFS required).
 *
 * SyncAccessHandle ownership: only ONE sync access handle may exist per file at
 * a time — a second `createSyncAccessHandle()` opener throws
 * NoModificationAllowedError. Every handle is therefore opened inside a
 * per-document Web Lock session (`navigator.locks`, `ifAvailable`): a second
 * tab degrades with WebStorageLockConflictError instead of crashing. Reads use
 * the async file API (concurrent readers are always allowed); `readRange`
 * falls back to async read+slice when the write lock is held elsewhere.
 */

import {
  CheckpointResult,
  OPFS_DOCS_DIR,
  OPFS_NAMESPACE_DIR,
  OPFS_POINTER_FILE,
  OPFS_SNAPSHOT_PREFIX,
  OPFS_WAL_FILE,
  StoragePointer,
  WebStorageError,
  WebStorageLockConflictError,
  WEB_STORAGE_SCHEMA_VERSION,
  manifestFileName,
  sanitizeRelPath,
  sanitizeStorageKey,
  snapshotFileName,
} from './types';

// ---- narrow structural interfaces (real OPFS handles satisfy these; fakes
//      implement them directly; real handles are cast at the deps boundary) ----

export interface OpfsSyncHandleLike {
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  truncate(size?: number): void;
  getSize(): number;
  close(): void;
}

export interface OpfsFileLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  size?: number;
  /**
   * Blob-style range slice (real `File`/`Blob` have it). Lets degraded range
   * reads materialize ONLY the requested byte range instead of the whole file
   * — critical for large `source.pdf` reads while another tab holds the lock.
   */
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export interface OpfsFileHandleLike {
  kind: string;
  getFile(): Promise<OpfsFileLike>;
  createSyncAccessHandle(): Promise<OpfsSyncHandleLike>;
  remove(): Promise<void>;
}

export interface OpfsDirHandleLike {
  kind: string;
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<OpfsDirHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterableIterator<[string, OpfsDirHandleLike | OpfsFileHandleLike]>;
}

// ── Compile-time API drift guard (TASK-210) ──────────────────────────────────
// The TASK-209 OPFS bug — opfsCore calling `getDirectory`/`remove` while the
// real FileSystemDirectoryHandle exposes `getDirectoryHandle`/`removeEntry` —
// slipped past fake-based unit tests because nothing verified these structural
// interfaces against the actual DOM lib types. This type-only assertion makes
// tsc fail the build if any member opfsCore relies on is absent from the real
// handle type, catching directory-handle API drift at compile time.
//
// Scope note: FileSystemSyncAccessHandle and FileSystemFileHandle's
// createSyncAccessHandle are Dedicated Worker-only (per spec) and live in
// lib.webworker, which this DOM-only tsconfig does not include. OpfsSyncHandleLike
// (read/write with {at}, getSize, truncate, flush, close) and OpfsFileHandleLike
// (getFile, createSyncAccessHandle, remove) were therefore verified by audit
// against the Web Worker lib types rather than by a compile-time assertion here.
type RequireTrue<T extends true> = T;
export type _OpfsDirHandleDriftGuard = RequireTrue<
  {
    [K in keyof OpfsDirHandleLike]: K extends keyof FileSystemDirectoryHandle ? true : false;
  }[keyof OpfsDirHandleLike]
>;

export interface LockManagerLike {
  request<T>(
    name: string,
    options: { ifAvailable?: boolean },
    callback: () => Promise<T> | T
  ): Promise<T | undefined>;
}

export interface OpfsCoreDeps {
  getRootDirectory(): Promise<OpfsDirHandleLike>;
  /** null → run unguarded (tests / environments without Web Locks). */
  locks: LockManagerLike | null;
  now?: () => number;
}

interface DocSession {
  docId: string;
  handles: Map<string, OpfsSyncHandleLike>;
  release: (() => void) | null;
  releaseSettled: boolean;
}

function isNotFoundError(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'NotFoundError';
}

function asTextEncoder(): TextEncoder {
  return new TextEncoder();
}

export class OpfsDocumentStore {
  private deps: OpfsCoreDeps;
  private sessions = new Map<string, DocSession>();
  private sessionFlights = new Map<string, Promise<DocSession | null>>();
  private rootPromise: Promise<OpfsDirHandleLike> | null = null;

  constructor(deps: OpfsCoreDeps) {
    this.deps = deps;
  }

  // ---- infrastructure ----

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private root(): Promise<OpfsDirHandleLike> {
    if (!this.rootPromise) {
      this.rootPromise = this.deps.getRootDirectory();
    }
    return this.rootPromise;
  }

  private async docsDir(): Promise<OpfsDirHandleLike> {
    const root = await this.root();
    const namespace = await root.getDirectoryHandle(OPFS_NAMESPACE_DIR, { create: true });
    return namespace.getDirectoryHandle(OPFS_DOCS_DIR, { create: true });
  }

  private async docDir(docId: string, create: boolean): Promise<OpfsDirHandleLike> {
    const docs = await this.docsDir();
    return docs.getDirectoryHandle(sanitizeStorageKey(docId), { create });
  }

  /** Resolve a relative path to a file handle, creating parent dirs as needed. */
  private async fileHandle(
    dir: OpfsDirHandleLike,
    relPath: string,
    create: boolean
  ): Promise<OpfsFileHandleLike> {
    const safeRel = sanitizeRelPath(relPath);
    if (!safeRel) {
      throw new WebStorageError('INTERNAL', `unsafe relative path: ${relPath}`);
    }
    const segments = safeRel.split('/');
    let current = dir;
    for (let i = 0; i < segments.length - 1; i++) {
      current = await current.getDirectoryHandle(segments[i], { create: true });
    }
    return current.getFileHandle(segments[segments.length - 1], { create });
  }

  // ---- Web Lock sessions (SyncAccessHandle ownership guard) ----

  /** DocIds this worker currently holds a write session (lock) for. */
  async heldDocIds(): Promise<string[]> {
    return Array.from(this.sessions.keys());
  }

  private openSession(docId: string, release: (() => void) | null): DocSession {
    const session: DocSession = {
      docId,
      handles: new Map(),
      release,
      releaseSettled: false,
    };
    this.sessions.set(docId, session);
    return session;
  }

  private async acquireSession(docId: string): Promise<DocSession | null> {
    if (!this.deps.locks) {
      // No lock manager available → run unguarded (tests / legacy envs).
      return this.openSession(docId, null);
    }
    let releaseFn: (() => void) | null = null;
    // The lock is held while this promise is pending; closeDoc() settles it.
    // Worker termination (tab close) releases it automatically.
    const sessionPromise = new Promise<void>((resolve) => {
      releaseFn = () => resolve();
    });
    // Resolution signal for the CALLER (not for the lock): fires as soon as we
    // know whether the lock was acquired. We must NOT await the request
    // promise itself — it stays pending for the whole session by design
    // (awaiting it here would deadlock the first write).
    let signal: (session: DocSession | null) => void = () => {};
    const acquired = new Promise<DocSession | null>((resolve) => {
      signal = resolve;
    });
    let requestPromise: Promise<unknown>;
    try {
      requestPromise = this.deps.locks.request(
        `inkstudio-opfs:${docId}`,
        { ifAvailable: true },
        () => {
          // The callback runs ONLY when the lock was acquired.
          signal(this.openSession(docId, releaseFn));
          return sessionPromise;
        }
      );
    } catch {
      // Broken lock manager → degrade to conflict rather than risk opening a
      // second sync handle (NoModificationAllowedError territory).
      signal(null);
      return acquired;
    }
    requestPromise.then(
      (value) => {
        // Unavailable (ifAvailable) → resolves undefined without the callback
        // ever running. Session end also resolves undefined, but by then
        // `signal` is already settled (promise resolution is idempotent).
        if (value === undefined) signal(null);
      },
      () => signal(null)
    );
    return acquired;
  }

  /**
   * Single-flight session acquisition. Returns null when the document write
   * lock is held by another context (caller decides: write paths throw
   * LOCK_CONFLICT, read paths degrade to async reads).
   */
  private ensureSession(docId: string): Promise<DocSession | null> {
    const existing = this.sessions.get(docId);
    if (existing) return Promise.resolve(existing);
    const flight = this.sessionFlights.get(docId);
    if (flight) return flight;
    const promise = this.acquireSession(docId).finally(() => {
      this.sessionFlights.delete(docId);
    });
    this.sessionFlights.set(docId, promise);
    return promise;
  }

  private async requireSession(docId: string): Promise<DocSession> {
    const session = await this.ensureSession(docId);
    if (!session) {
      throw new WebStorageLockConflictError();
    }
    return session;
  }

  private async sessionHandle(
    session: DocSession,
    docId: string,
    relPath: string,
    create: boolean
  ): Promise<OpfsSyncHandleLike> {
    const cached = session.handles.get(relPath);
    if (cached) return cached;
    const dir = await this.docDir(docId, create);
    const fh = await this.fileHandle(dir, relPath, create);
    const handle = await fh.createSyncAccessHandle();
    session.handles.set(relPath, handle);
    return handle;
  }

  /** Run `fn` with a lock-guarded sync handle (creating the file when asked). */
  private async withSyncHandle<T>(
    docId: string,
    relPath: string,
    create: boolean,
    fn: (handle: OpfsSyncHandleLike) => T
  ): Promise<T> {
    const session = await this.requireSession(docId);
    const handle = await this.sessionHandle(session, docId, relPath, create);
    return fn(handle);
  }

  /** Close all handles + release the document lock (idempotent). */
  async closeDoc(docId: string): Promise<void> {
    const session = this.sessions.get(docId);
    if (!session) return;
    this.sessions.delete(docId);
    for (const handle of session.handles.values()) {
      try {
        handle.close();
      } catch {
        // already closed / invalid — nothing to do
      }
    }
    session.handles.clear();
    if (session.release && !session.releaseSettled) {
      session.releaseSettled = true;
      session.release();
    }
  }

  // ---- file operations ----

  async writeFile(docId: string, relPath: string, bytes: Uint8Array): Promise<void> {
    await this.withSyncHandle(docId, relPath, true, (handle) => {
      handle.truncate(0);
      if (bytes.byteLength > 0) {
        handle.write(bytes, { at: 0 });
      }
      handle.flush();
    });
  }

  /** Async whole-file read — safe without the write lock (concurrent readers). */
  async readFile(docId: string, relPath: string): Promise<Uint8Array | null> {
    try {
      const dir = await this.docDir(docId, false);
      const fh = await this.fileHandle(dir, relPath, false);
      const file = await fh.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  /**
   * Byte-range read (source.pdf streaming): sync-handle range read when the
   * write lock is available; async read+slice fallback when another tab holds
   * it (degraded but never crashes).
   */
  async readRange(
    docId: string,
    relPath: string,
    offset: number,
    length: number
  ): Promise<Uint8Array | null> {
    if (!Number.isFinite(offset) || offset < 0) {
      throw new WebStorageError('INTERNAL', `invalid read offset: ${offset}`);
    }
    if (!Number.isFinite(length) || length <= 0) {
      return new Uint8Array(0);
    }
    const session = await this.ensureSession(docId);
    if (session) {
      try {
        const handle = await this.sessionHandle(session, docId, relPath, false);
        const size = handle.getSize();
        const start = Math.min(offset, size);
        const end = Math.min(start + length, size);
        const out = new Uint8Array(Math.max(0, end - start));
        if (out.byteLength > 0) {
          handle.read(out, { at: start });
        }
        return out;
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
        return null;
      }
    }
    // Degraded path: lock held elsewhere → async range read via File.slice, so
    // a large source.pdf is never materialized whole in RAM just for a range.
    // (Blob.slice clamps start/end to the file size, matching the sync path.)
    try {
      const dir = await this.docDir(docId, false);
      const fh = await this.fileHandle(dir, relPath, false);
      const file = await fh.getFile();
      const size = file.size ?? 0;
      const start = Math.min(offset, size);
      const end = Math.min(offset + length, size);
      if (end <= start) return new Uint8Array(0);
      return new Uint8Array(await file.slice(start, end).arrayBuffer());
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  /** Append bytes at EOF; returns the new file size. `flush` defaults to true. */
  async appendBytes(
    docId: string,
    relPath: string,
    bytes: Uint8Array,
    flush = true
  ): Promise<number> {
    return this.withSyncHandle(docId, relPath, true, (handle) => {
      const at = handle.getSize();
      if (bytes.byteLength > 0) {
        handle.write(bytes, { at });
      }
      if (flush) {
        handle.flush();
      }
      return at + bytes.byteLength;
    });
  }

  async flushFile(docId: string, relPath: string): Promise<void> {
    await this.withSyncHandle(docId, relPath, false, (handle) => {
      handle.flush();
    }).catch((err) => {
      // Flushing a file that was never created is a no-op.
      if (!isNotFoundError(err)) throw err;
    });
  }

  async truncateFile(docId: string, relPath: string, size: number): Promise<void> {
    await this.withSyncHandle(docId, relPath, false, (handle) => {
      handle.truncate(size);
      handle.flush();
    }).catch((err) => {
      // Truncating a file that was never created is a no-op.
      if (!isNotFoundError(err)) throw err;
    });
  }

  async fileSize(docId: string, relPath: string): Promise<number | null> {
    try {
      const dir = await this.docDir(docId, false);
      const fh = await this.fileHandle(dir, relPath, false);
      const file = await fh.getFile();
      if (typeof file.size === 'number') return file.size;
      const bytes = await file.arrayBuffer();
      return bytes.byteLength;
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  /** Recursive list of all file relative paths in the document directory. */
  async listFiles(docId: string): Promise<string[]> {
    const out: string[] = [];
    const docs = await this.docsDir();
    let dir: OpfsDirHandleLike;
    try {
      dir = await docs.getDirectoryHandle(sanitizeStorageKey(docId), { create: false });
    } catch (err) {
      if (isNotFoundError(err)) return out;
      throw err;
    }
    await this.walkDir(dir, '', out);
    return out;
  }

  private async walkDir(
    dir: OpfsDirHandleLike,
    prefix: string,
    out: string[]
  ): Promise<void> {
    for await (const [name, handle] of dir.entries()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === 'directory') {
        const sub = await dir.getDirectoryHandle(name, { create: false });
        await this.walkDir(sub, path, out);
      } else {
        out.push(path);
      }
    }
  }

  // ---- pointer + checkpoint (atomic commit) ----

  async readPointer(docId: string): Promise<StoragePointer | null> {
    const bytes = await this.readFile(docId, OPFS_POINTER_FILE);
    if (!bytes || bytes.byteLength === 0) return null;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<StoragePointer>;
      if (typeof parsed?.manifest !== 'string' || !parsed.manifest) return null;
      const seq = Number.isFinite(parsed.seq) ? (parsed.seq as number) : 0;
      const updatedAt = Number.isFinite(parsed.updatedAt) ? (parsed.updatedAt as number) : 0;
      const schemaVersion = Number.isFinite(parsed.schemaVersion)
        ? (parsed.schemaVersion as number)
        : WEB_STORAGE_SCHEMA_VERSION;
      // TASK-210 — optional `.ink` snapshot referenced by this commit.
      const snapshot =
        typeof parsed?.snapshot === 'string' && parsed.snapshot ? parsed.snapshot : null;
      return { schemaVersion, manifest: parsed.manifest, snapshot, seq, updatedAt };
    } catch {
      return null; // torn pointer from a crash mid-swap → caller falls back to scan
    }
  }

  /**
   * Atomic checkpoint: write the new manifest (and, when provided, the TASK-210
   * `.ink` raster snapshot) to their own generation-numbered files and flush,
   * then flip the CURRENT pointer (the only commit point), then optionally
   * compact (delete superseded manifests + snapshots + truncate the WAL).
   *
   * A crash before the flip leaves the previous pointer valid; a crash
   * mid-write leaves unreferenced partial files the load-time fallback scan
   * skips. The snapshot is tied into the SAME commit point as the manifest —
   * it is never overwritten independently of WAL truncation / seq advancement.
   */
  async checkpoint(
    docId: string,
    opts: {
      manifestBytes: Uint8Array;
      /** TASK-210 — `.ink` v2 ZIP raster snapshot (null/absent = metadata-only). */
      snapshotBytes?: Uint8Array | null;
      truncateWal?: boolean;
    }
  ): Promise<CheckpointResult> {
    return this.requireSession(docId).then(async (session) => {
      const pointer = await this.readPointer(docId);
      const nextSeq = (pointer?.seq ?? 0) + 1;
      const manifestFile = manifestFileName(nextSeq);

      // 1. New manifest file — unreferenced until the pointer flips.
      const hManifest = await this.sessionHandle(session, docId, manifestFile, true);
      hManifest.truncate(0);
      if (opts.manifestBytes.byteLength > 0) {
        hManifest.write(opts.manifestBytes, { at: 0 });
      }
      hManifest.flush();

      // 1b. TASK-210 — new `.ink` raster snapshot file (same generation seq),
      //     flushed before the pointer flip so raster + manifest commit together.
      let snapshotFile: string | null = null;
      if (opts.snapshotBytes && opts.snapshotBytes.byteLength > 0) {
        snapshotFile = snapshotFileName(nextSeq);
        const hSnap = await this.sessionHandle(session, docId, snapshotFile, true);
        hSnap.truncate(0);
        hSnap.write(opts.snapshotBytes, { at: 0 });
        hSnap.flush();
      }

      // 2. Pointer swap — the commit point.
      const updatedAt = this.now();
      const pointerJson = JSON.stringify({
        schemaVersion: WEB_STORAGE_SCHEMA_VERSION,
        manifest: manifestFile,
        ...(snapshotFile ? { snapshot: snapshotFile } : {}),
        seq: nextSeq,
        updatedAt,
      });
      const hPointer = await this.sessionHandle(session, docId, OPFS_POINTER_FILE, true);
      hPointer.truncate(0);
      hPointer.write(asTextEncoder().encode(pointerJson), { at: 0 });
      hPointer.flush();

      // 3. Compaction (best effort): drop superseded manifests AND snapshots,
      //    then the WAL — safe only AFTER the pointer swap made the new
      //    manifest + snapshot durable.
      await this.deleteSupersededManifests(docId, manifestFile);
      await this.deleteSupersededSnapshots(docId, snapshotFile);
      if (opts.truncateWal) {
        try {
          const hWal = await this.sessionHandle(session, docId, OPFS_WAL_FILE, true);
          hWal.truncate(0);
          hWal.flush();
        } catch (err) {
          if (!isNotFoundError(err)) throw err;
        }
      }

      return { manifestFile, snapshotFile, seq: nextSeq, updatedAt };
    });
  }

  /**
   * BUG #12: close any cached sync access handle for the given relative paths
   * before `removeEntry` — a still-open handle makes OPFS throw
   * NoModificationAllowedError, which the old `catch {}` swallowed, leaking
   * full multi-MB snapshots and OS file descriptors every checkpoint.
   */
  private closeCachedHandles(docId: string, relPaths: string[]): void {
    const session = this.sessions.get(docId);
    if (!session) return;
    for (const relPath of relPaths) {
      const handle = session.handles.get(relPath);
      if (handle) {
        try {
          handle.close();
        } catch {
          // already closed / invalid — nothing to do
        }
        session.handles.delete(relPath);
      }
    }
  }

  private async deleteSupersededManifests(
    docId: string,
    keepFile: string
  ): Promise<void> {
    try {
      const dir = await this.docDir(docId, false);
      const doomed: string[] = [];
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === 'file' && name !== keepFile && name.startsWith('manifest-')) {
          doomed.push(name);
        }
      }
      if (doomed.length === 0) return;
      this.closeCachedHandles(docId, doomed);
      for (const name of doomed) {
        try {
          await dir.removeEntry(name);
        } catch {
          // best effort — stale manifests are harmless
        }
      }
    } catch {
      // best effort
    }
  }

  /**
   * TASK-210 — delete superseded `.ink` snapshot files (everything except
   * `keepFile`). GUARD: when `keepFile` is null this checkpoint carried no
   * raster, so we must NOT delete the existing snapshots — destroying the last
   * good raster would be data loss. Skip deletion entirely; the next snapshot
   * checkpoint's compaction reclaims them. (Current callers also skip the
   * checkpoint when the raster serialize fails, but this guards future ones.)
   */
  private async deleteSupersededSnapshots(
    docId: string,
    keepFile: string | null
  ): Promise<void> {
    if (keepFile === null) return;
    try {
      const dir = await this.docDir(docId, false);
      const doomed: string[] = [];
      for await (const [name, handle] of dir.entries()) {
        if (
          handle.kind === 'file' &&
          name !== keepFile &&
          name.startsWith(OPFS_SNAPSHOT_PREFIX)
        ) {
          doomed.push(name);
        }
      }
      if (doomed.length === 0) return;
      this.closeCachedHandles(docId, doomed);
      for (const name of doomed) {
        try {
          await dir.removeEntry(name);
        } catch {
          // best effort — stale snapshots are harmless
        }
      }
    } catch {
      // best effort
    }
  }

  // ---- lifecycle ----

  /** Delete the whole document directory (requires the write lock). */
  async deleteDoc(docId: string): Promise<void> {
    await this.requireSession(docId);
    await this.closeDoc(docId);
    const docs = await this.docsDir();
    try {
      const dir = await docs.getDirectoryHandle(sanitizeStorageKey(docId), { create: false });
      await this.removeDirRecursive(dir);
      await docs.removeEntry(sanitizeStorageKey(docId));
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
    }
  }

  private async removeDirRecursive(dir: OpfsDirHandleLike): Promise<void> {
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'directory') {
        const sub = await dir.getDirectoryHandle(name, { create: false });
        await this.removeDirRecursive(sub);
        await dir.removeEntry(name);
      } else {
        await dir.removeEntry(name);
      }
    }
  }

  // ---- bundle export/import (raw backup escape hatch) ----

  /** Read every file of the document (async — works without the write lock). */
  async exportDocFiles(docId: string): Promise<Record<string, Uint8Array>> {
    const files = await this.listFiles(docId);
    const out: Record<string, Uint8Array> = {};
    for (const rel of files) {
      const bytes = await this.readFile(docId, rel);
      if (bytes) out[rel] = bytes;
    }
    return out;
  }

  /** Write a full set of files into the document directory (replaces content). */
  async importDocFiles(
    docId: string,
    files: Record<string, Uint8Array>
  ): Promise<void> {
    for (const rel of Object.keys(files)) {
      if (!sanitizeRelPath(rel)) {
        throw new WebStorageError('CORRUPT', `unsafe bundle path: ${rel}`);
      }
    }
    await this.deleteDoc(docId).catch((err) => {
      if (err instanceof WebStorageLockConflictError) throw err;
      // missing directory → nothing to replace
      if ((err as { name?: string } | null)?.name === 'NotFoundError') return;
      throw err;
    });
    await this.requireSession(docId);
    for (const [rel, bytes] of Object.entries(files)) {
      await this.writeFile(docId, rel, bytes);
    }
  }
}