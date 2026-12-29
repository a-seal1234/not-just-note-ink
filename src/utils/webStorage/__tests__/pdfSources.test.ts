/**
 * TASK-214 (Slice 2) — multi-source PDF storage tests:
 * - `sources/pdf/<sourceId>.pdf` path helpers (sanitize + parse round-trip),
 * - multi-source save/load round-trip (sizes reported, bytes stay out of RAM),
 * - `includeSources: false` recovery-checkpoint skip (bytes never written,
 *   existing sources survive checkpoints untouched),
 * - per-source byte-range streaming (`readPdfRange`/`getPdfSize`/`writePdf`),
 * - chunked append/truncate primitives used by services/pdfIngest,
 * - the TASK-210 degraded-read fallback for sources/pdf/* while another tab
 *   holds the document write lock.
 *
 * Driven with an OpfsDocumentStore over the in-memory fakes (the store
 * structurally satisfies OpfsClientLike), same pattern as the TASK-209 suite.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OpfsDocumentStore, type OpfsCoreDeps } from '../opfsCore';
import {
  OPFS_PDF_FILE,
  OPFS_PDF_SOURCES_DIR,
  WebStorageLockConflictError,
  pageInkRelPath,
  parsePdfSourceId,
  pdfSourceFileName,
  pdfSourceRelPath,
} from '../types';
import { createWebDocumentStorage } from '../webDocumentStorage';
import { resetCatalogDbCache } from '../catalog';
import { FakeIDBFactory, FakeLockManager, FakeOpfsDir } from './fakes';

function makeClock(): () => number {
  let t = 1_700_000_000_000;
  return () => (t += 1000);
}

function makeStore(locks: FakeLockManager | null, root: FakeOpfsDir): OpfsDocumentStore {
  const deps: OpfsCoreDeps = {
    getRootDirectory: async () => root,
    locks,
    now: makeClock(),
  };
  return new OpfsDocumentStore(deps);
}

function patternBytes(size: number, seed = 251): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 7) % seed;
  return out;
}

let idbRestore: (() => void) | null = null;

function installFakeIndexedDB(): FakeIDBFactory {
  const factory = new FakeIDBFactory();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', {
    value: factory,
    configurable: true,
    writable: true,
  });
  resetCatalogDbCache();
  idbRestore = () => {
    if (previous) {
      Object.defineProperty(globalThis, 'indexedDB', previous);
    } else {
      delete (globalThis as Record<string, unknown>).indexedDB;
    }
    resetCatalogDbCache();
  };
  return factory;
}

beforeEach(() => {
  installFakeIndexedDB();
});

afterEach(() => {
  idbRestore?.();
  idbRestore = null;
});

describe('webStorage — TASK-214 multi-source PDF path helpers', () => {
  it('builds sources/pdf/<sourceId>.pdf and sanitizes the sourceId', () => {
    expect(pdfSourceRelPath('src-abc123')).toBe('sources/pdf/src-abc123.pdf');
    expect(pdfSourceFileName('src-abc123')).toBe('src-abc123.pdf');
    // Same key-sanitization rules as docIds/tile keys: invalid chars → '_',
    // runs of dots collapsed (path-traversal safe).
    expect(pdfSourceRelPath('bad id/../../x')).toBe('sources/pdf/bad_id_____x.pdf');
  });

  it('rejects an empty sourceId (a source must be identifiable)', () => {
    expect(() => pdfSourceFileName('')).toThrow();
    expect(() => pdfSourceFileName('   ')).toThrow();
    expect(() => pdfSourceRelPath('')).toThrow();
  });

  it('parsePdfSourceId round-trips pdfSourceRelPath and rejects anything else', () => {
    expect(parsePdfSourceId(pdfSourceRelPath('src-abc123'))).toBe('src-abc123');
    expect(parsePdfSourceId('sources/pdf/bad_id_.._.._x.pdf')).toBe('bad_id_.._.._x');
    // Legacy single-source file is NOT a multi-source path.
    expect(parsePdfSourceId(OPFS_PDF_FILE)).toBeNull();
    expect(parsePdfSourceId('sources/other/x.pdf')).toBeNull();
    expect(parsePdfSourceId('sources/pdf/a/b.pdf')).toBeNull();
    expect(parsePdfSourceId('sources/pdf/.pdf')).toBeNull();
    expect(parsePdfSourceId('tiles/layer1/0_0.bin')).toBeNull();
  });
});

describe('webStorage — multi-source save/load round-trip', () => {
  it('writes each source to sources/pdf/<sourceId>.pdf alongside the legacy file', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const store = makeStore(new FakeLockManager(), root);
    const storage = createWebDocumentStorage({ client: store });

    const legacyPdf = patternBytes(1024, 199);
    const pdfA = patternBytes(4096, 251);
    const pdfB = patternBytes(8192, 253);
    await storage.saveDocument('doc-src', {
      title: 'Multi Source',
      manifest: { v: 1 },
      pdf: legacyPdf,
      pdfSources: { 'src-a': pdfA, 'src-b': pdfB },
    });

    const files = await store.listFiles('doc-src');
    expect(files).toContain(OPFS_PDF_FILE);
    expect(files).toContain('sources/pdf/src-a.pdf');
    expect(files).toContain('sources/pdf/src-b.pdf');
  });

  it('loadDocument reports per-source sizes without loading the bytes', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const store = makeStore(new FakeLockManager(), root);
    const storage = createWebDocumentStorage({ client: store });
    await storage.saveDocument('doc-src', {
      manifest: { v: 1 },
      pdf: patternBytes(1024, 199),
      pdfSources: { 'src-a': patternBytes(4096, 251), 'src-b': patternBytes(8192, 253) },
    });

    const loaded = await storage.loadDocument('doc-src');
    expect(loaded).not.toBeNull();
    // Multi-source map: sourceId → byte size (bytes stay byte-range readable).
    expect(loaded!.pdfSources).toEqual({ 'src-a': 4096, 'src-b': 8192 });
    // Legacy semantics unchanged: hasPdf/pdfSize describe source.pdf only.
    expect(loaded!.hasPdf).toBe(true);
    expect(loaded!.pdfSize).toBe(1024);
  });

  it('loadDocument reports an empty pdfSources map for legacy-only documents', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    await storage.saveDocument('doc-legacy', {
      manifest: { v: 1 },
      pdf: patternBytes(512),
    });
    const loaded = await storage.loadDocument('doc-legacy');
    expect(loaded!.pdfSources).toEqual({});
    expect(loaded!.hasPdf).toBe(true);
  });
});

describe('webStorage — includeSources:false (recovery checkpoint skip)', () => {
  it('skips BOTH legacy pdf and multi-source writes when includeSources is false', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const store = makeStore(new FakeLockManager(), root);
    const storage = createWebDocumentStorage({ client: store });

    await storage.saveDocument(
      'doc-skip',
      {
        manifest: { v: 1 },
        pdf: patternBytes(512),
        pdfSources: { 'src-x': patternBytes(2048) },
      },
      { includeSources: false }
    );

    const files = await store.listFiles('doc-skip');
    expect(files).not.toContain(OPFS_PDF_FILE);
    expect(files.some((rel) => rel.startsWith(`${OPFS_PDF_SOURCES_DIR}/`))).toBe(false);

    const loaded = await storage.loadDocument('doc-skip');
    expect(loaded!.hasPdf).toBe(false);
    expect(loaded!.pdfSources).toEqual({});
  });

  it('checkpoints with includeSources:false leave existing sources untouched', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    const pdfA = patternBytes(4096, 251);

    // Ingest once (explicit save packs the source).
    await storage.saveDocument('doc-ckpt', {
      manifest: { v: 1 },
      pdfSources: { 'src-a': pdfA },
    });
    // Recovery-style checkpoint: manifest-only, sources excluded.
    await storage.saveDocument(
      'doc-ckpt',
      { manifest: { v: 2 } },
      { truncateWal: true, includeSources: false }
    );

    // The source survived the checkpoint byte-identical and still streams.
    expect(await storage.getPdfSize('doc-ckpt', 'src-a')).toBe(pdfA.byteLength);
    const range = await storage.readPdfRange('doc-ckpt', 100, 50, 'src-a');
    expect(Array.from(range!)).toEqual(Array.from(pdfA.subarray(100, 150)));
  });

  it('includeSources defaults to true (explicit saves pack sources)', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const store = makeStore(new FakeLockManager(), root);
    const storage = createWebDocumentStorage({ client: store });
    await storage.saveDocument('doc-default', {
      manifest: { v: 1 },
      pdfSources: { 'src-a': patternBytes(128) },
    });
    const files = await store.listFiles('doc-default');
    expect(files).toContain('sources/pdf/src-a.pdf');
  });
});

describe('webStorage — per-source byte-range streaming', () => {
  it('reads/writes sizes per sourceId; legacy path stays separate', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    const pdfA = patternBytes(4096, 251);
    const pdfB = patternBytes(8192, 253);

    await storage.writePdf('doc-range', pdfA, 'src-a');
    await storage.writePdf('doc-range', pdfB, 'src-b');

    expect(await storage.getPdfSize('doc-range', 'src-a')).toBe(4096);
    expect(await storage.getPdfSize('doc-range', 'src-b')).toBe(8192);
    // No legacy source.pdf in this doc.
    expect(await storage.getPdfSize('doc-range')).toBeNull();

    const range = await storage.readPdfRange('doc-range', 4000, 100, 'src-a');
    expect(Array.from(range!)).toEqual(Array.from(pdfA.subarray(4000, 4100)));
    // Legacy range read targets source.pdf only → null when absent.
    expect(await storage.readPdfRange('doc-range', 0, 10)).toBeNull();
    // Unknown source → null (no crash).
    expect(await storage.readPdfRange('doc-range', 0, 10, 'src-zzz')).toBeNull();

    expect(await storage.listPdfSources('doc-range')).toEqual({
      'src-a': 4096,
      'src-b': 8192,
    });
  });

  it('appendPdfSource concatenates chunks; truncatePdfSource resets (no-op when absent)', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    const chunk1 = patternBytes(1000, 251);
    const chunk2 = patternBytes(500, 253);

    // The append return value is the LOGICAL file size (bytes written so far).
    expect(await storage.appendPdfSource('doc-append', 'src-c', chunk1)).toBe(1000);
    expect(await storage.appendPdfSource('doc-append', 'src-c', chunk2)).toBe(1500);

    // Chunks concatenate in order. (Asserted on bytes rather than getPdfSize:
    // the in-memory fake grows its buffer 2x on append, so the physical size
    // can over-report the logical content — real OPFS extends exactly.)
    const whole = await storage.readPdfRange('doc-append', 0, 1500, 'src-c');
    expect(Array.from(whole!)).toEqual([...Array.from(chunk1), ...Array.from(chunk2)]);

    await storage.truncatePdfSource('doc-append', 'src-c');
    expect(await storage.getPdfSize('doc-append', 'src-c')).toBe(0);

    // Truncating a source that was never created is a no-op (fresh ingest).
    await storage.truncatePdfSource('doc-append', 'src-never');
  });
});

describe('webStorage — TASK-214 readPdfSourceBytes (whole-file source read)', () => {
  it('reads the full bytes of a stored source PDF', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    const pdfA = patternBytes(4096, 251);
    await storage.writePdf('doc-full', pdfA, 'src-a');

    const bytes = await storage.readPdfSourceBytes('doc-full', 'src-a');
    expect(bytes).not.toBeNull();
    expect(Array.from(bytes!)).toEqual(Array.from(pdfA));
  });

  it('returns null for a missing or empty source (unknown-source signal)', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(new FakeLockManager(), root) });
    await storage.writePdf('doc-full', patternBytes(100, 251), 'src-empty');
    await storage.truncatePdfSource('doc-full', 'src-empty');

    // Never-written source → null (no crash).
    expect(await storage.readPdfSourceBytes('doc-full', 'src-zzz')).toBeNull();
    // Truncated-to-zero source → null.
    expect(await storage.readPdfSourceBytes('doc-full', 'src-empty')).toBeNull();
  });

  it('preserves the TASK-210 degraded read while another tab holds the lock', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const tabA = createWebDocumentStorage({ client: makeStore(locks, root) });
    const tabB = createWebDocumentStorage({ client: makeStore(locks, root) });
    const pdf = patternBytes(2048, 251);
    await tabA.saveDocument('doc-deg-full', {
      manifest: { v: 1 },
      pdfSources: { 'src-a': pdf },
    });

    // Tab B reads the WHOLE source through the degraded async slice path
    // while tab A holds the document write lock (never crashes, correct bytes).
    const bytes = await tabB.readPdfSourceBytes('doc-deg-full', 'src-a');
    expect(bytes).not.toBeNull();
    expect(Array.from(bytes!)).toEqual(Array.from(pdf));
  });
});

describe('webStorage — TASK-214 per-page ink snapshots (notebook page switching)', () => {
  it('builds pages/<pageId>.ink and sanitizes the pageId', () => {
    expect(pageInkRelPath('page-abc')).toBe('pages/page-abc.ink');
    // Same key-sanitization rules as docIds: invalid chars → '_', runs of
    // dots collapsed (path-traversal safe).
    expect(pageInkRelPath('bad id/../x')).toBe('pages/bad_id___x.ink');
  });

  it('round-trips page ink bytes; never-visited pages read as null', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const store = makeStore(new FakeLockManager(), root);
    const storage = createWebDocumentStorage({ client: store });

    const inkA = patternBytes(2048, 251);
    const inkB = patternBytes(512, 253);
    await storage.writePageInk('doc-pages', 'page-a', inkA);
    await storage.writePageInk('doc-pages', 'page-b', inkB);

    expect(await storage.readPageInk('doc-pages', 'page-a')).toEqual(inkA);
    expect(await storage.readPageInk('doc-pages', 'page-b')).toEqual(inkB);
    // Never-visited page → null (fresh-blank-page signal for the switcher).
    expect(await storage.readPageInk('doc-pages', 'page-zzz')).toBeNull();

    const files = await store.listFiles('doc-pages');
    expect(files).toContain('pages/page-a.ink');
    expect(files).toContain('pages/page-b.ink');
  });

  it('overwrites a page snapshot on re-visit (no stale tail)', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({
      client: makeStore(new FakeLockManager(), root),
    });
    await storage.writePageInk('doc-rewrite', 'page-a', patternBytes(4096, 251));
    const smaller = patternBytes(100, 253);
    await storage.writePageInk('doc-rewrite', 'page-a', smaller);
    expect(await storage.readPageInk('doc-rewrite', 'page-a')).toEqual(smaller);
  });
});

describe('webStorage — TASK-210 degraded read for multi-source PDFs', () => {
  it('a second tab streams source ranges while the first holds the lock', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const tabA = createWebDocumentStorage({ client: makeStore(locks, root) });
    const tabB = createWebDocumentStorage({ client: makeStore(locks, root) });

    const pdfA = patternBytes(64 * 1024, 251);
    await tabA.saveDocument('doc-deg', {
      manifest: { v: 1 },
      pdfSources: { 'src-a': pdfA },
    });

    // Tab B READS a source range through the degraded async slice path while
    // tab A holds the document write lock (never crashes, correct bytes).
    const range = await tabB.readPdfRange('doc-deg', 1000, 500, 'src-a');
    expect(Array.from(range!)).toEqual(Array.from(pdfA.subarray(1000, 1500)));

    // Tab B cannot WRITE while A holds the lock (surfaced, not silent).
    await expect(
      tabB.appendPdfSource('doc-deg', 'src-a', new Uint8Array([1]))
    ).rejects.toThrow(WebStorageLockConflictError);

    // Tab A closes → tab B takes over and can append.
    await tabA.closeDocument('doc-deg');
    // The append return value is the logical size (fake 2x buffer growth can
    // over-report the physical size — see the append test note).
    expect(await tabB.appendPdfSource('doc-deg', 'src-a', new Uint8Array([9]))).toBe(
      pdfA.byteLength + 1
    );
    // The appended byte landed right after the original source content.
    const tail = await tabB.readPdfRange('doc-deg', pdfA.byteLength, 1, 'src-a');
    expect(Array.from(tail!)).toEqual([9]);
  });
});