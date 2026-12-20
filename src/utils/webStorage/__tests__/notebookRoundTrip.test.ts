/**
 * TASK-214 — multi-page Notebook round-trip across Web OPFS save & reopen.
 *
 * Regression cover for the two reported defects:
 *   1. Saving a multi-page notebook overwrote the document with single-page
 *      raw `.ink` bytes and dropped the notebook model — reopen lost every
 *      page (NotebookPageNav gone, PdfLinked sources orphaned).
 *   2. The reopen path never restored `doc.notebook`, even when the OPFS
 *      display name lacked the `.noteink` suffix.
 *
 * The storage facade is driven with an OpfsDocumentStore over in-memory fakes
 * (same pattern as webDocumentStorage.test.ts), so no Worker/OPFS is needed.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OpfsDocumentStore, type OpfsCoreDeps } from '../opfsCore';
import { OPFS_DOC_META_FILE } from '../types';
import { createWebDocumentStorage } from '../webDocumentStorage';
import {
  buildNotebookDocMeta,
  extractNotebookFromDocMeta,
} from '../notebookMeta';
import { resetCatalogDbCache } from '../catalog';
import { FakeIDBFactory, FakeLockManager, FakeOpfsDir } from './fakes';
import type { NotebookDocumentMeta } from '../../../types/editor';

function makeStore(locks: FakeLockManager | null, root: FakeOpfsDir): OpfsDocumentStore {
  const deps: OpfsCoreDeps = {
    getRootDirectory: async () => root,
    locks,
    now: (() => {
      let t = 1_700_000_000_000;
      return () => (t += 1000);
    })(),
  };
  return new OpfsDocumentStore(deps);
}

function patternBytes(size: number, seed = 251): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 7) % seed;
  return out;
}

let idbRestore: (() => void) | null = null;

function installFakeIndexedDB(): void {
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
}

beforeEach(() => {
  installFakeIndexedDB();
});

afterEach(() => {
  idbRestore?.();
  idbRestore = null;
});

/** A 3-page notebook with one PdfLinked source (the reported regression shape). */
function makeNotebook(): NotebookDocumentMeta {
  return {
    format: 'noteink-v1',
    schema_version: 1,
    name: 'My Notebook',
    pages: [
      { id: 'page-a', dimensions: { width: 893, height: 1263, dpi: 108 }, ink: 'layers/page-a.json' },
      { id: 'page-b', dimensions: { width: 893, height: 1263, dpi: 108 }, ink: 'layers/page-b.json' },
      { id: 'page-c', dimensions: { width: 1920, height: 1080 }, ink: 'layers/page-c.json' },
    ],
    sources: [
      {
        id: 'src-pdf-1',
        kind: 'pdf',
        path: 'sources/pdf/src-pdf-1.pdf',
        sha256: 'abc123',
        pageCount: 3,
      },
    ],
    activePageIndex: 1,
  };
}

describe('notebookMeta — buildNotebookDocMeta / extractNotebookFromDocMeta', () => {
  it('builds the doc-meta carrier for a notebook and null for plain canvases', () => {
    const notebook = makeNotebook();
    const meta = buildNotebookDocMeta({
      name: 'My Notebook',
      dimensions: { width: 893, height: 1263, dpi: 108 },
      notebook,
    });
    expect(meta).not.toBeNull();
    expect(meta!.mode).toBe('notebook');
    expect(meta!.pageCount).toBe(3);
    expect(meta!.fileType).toBe('.noteink');
    expect(meta!.notebook).toEqual(notebook);

    // Plain canvas (no notebook model) → null meta (save path keeps fallback).
    expect(
      buildNotebookDocMeta({
        name: 'Plain',
        dimensions: { width: 100, height: 100 },
        notebook: null,
      })
    ).toBeNull();
    expect(
      buildNotebookDocMeta({
        name: 'Empty',
        dimensions: { width: 100, height: 100 },
        notebook: { ...notebook, pages: [] },
      })
    ).toBeNull();
  });

  it('extracts the notebook model from the carrier (and clamps stale indices)', () => {
    const notebook = makeNotebook();
    const meta = buildNotebookDocMeta({
      name: 'My Notebook',
      dimensions: { width: 893, height: 1263 },
      notebook,
    });
    expect(extractNotebookFromDocMeta(meta)).toEqual(notebook);

    // Stale/torn activePageIndex clamps to page 1 instead of crashing.
    const torn = { ...meta!, notebook: { ...notebook, activePageIndex: 99 } };
    expect(extractNotebookFromDocMeta(torn)!.activePageIndex).toBe(0);

    // Garbage in → null (graceful degradation, never throws).
    expect(extractNotebookFromDocMeta(null)).toBeNull();
    expect(extractNotebookFromDocMeta('nope')).toBeNull();
    expect(extractNotebookFromDocMeta({ mode: 'canvas' })).toBeNull();
    expect(extractNotebookFromDocMeta({ format: 'ink-v2' })).toBeNull();
  });

  it('accepts a raw NotebookDocumentMeta (future .noteink ZIP manifests)', () => {
    const notebook = makeNotebook();
    expect(extractNotebookFromDocMeta(notebook)).toEqual(notebook);
  });
});

describe('TASK-214 — OPFS notebook round-trip (save → cold-start reopen)', () => {
  it('preserves the full notebook state across save + reopen', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(locks, root) });

    const notebook = makeNotebook();
    // Page 2 is the active page (the reported regression: saving on Page 2+).
    const activeInk = patternBytes(128, 199);
    const meta = buildNotebookDocMeta({
      name: notebook.name,
      dimensions: { width: 893, height: 1263, dpi: 108 },
      notebook,
    });

    // Simulate the save path: notebook meta + active-page ink snapshot +
    // inactive pages' ink + the PDF source (all written under one docId).
    await storage.saveDocument(
      'doc-nb',
      {
        title: 'My Notebook',
        manifest: { sessionId: 'doc-nb', documentName: 'My Notebook' },
        inkBytes: activeInk,
        meta,
        pdfSources: { 'src-pdf-1': patternBytes(512, 131) },
      },
      { includeSources: true }
    );
    await storage.writePageInk('doc-nb', 'page-a', patternBytes(64, 101));
    await storage.writePageInk('doc-nb', 'page-c', patternBytes(64, 151));

    // Simulate the tab closing (handles + write lock released), then reopen
    // with a FRESH storage instance — the cold-start path.
    await storage.closeDocument('doc-nb');
    const reloaded = createWebDocumentStorage({ client: makeStore(locks, root) });

    // 1. doc-meta carrier survives (display name has NO .noteink suffix).
    const docMeta = await reloaded.readDocumentMeta('doc-nb');
    expect(docMeta).not.toBeNull();
    expect(docMeta!.title).toBe('My Notebook');
    const restored = extractNotebookFromDocMeta(docMeta!.meta);
    expect(restored).not.toBeNull();
    expect(restored!.pages.length).toBe(3); // pages.length > 1 — NotebookPageNav 1..N
    expect(restored!.activePageIndex).toBe(1);
    expect(restored!.sources).toHaveLength(1);
    expect(restored!.sources[0].kind).toBe('pdf');
    expect(restored!.sources[0].path).toBe('sources/pdf/src-pdf-1.pdf');

    // 2. The active page's ink snapshot round-trips byte-identical.
    const loaded = await reloaded.loadDocument('doc-nb');
    expect(loaded).not.toBeNull();
    expect(loaded!.inkBytes).toEqual(activeInk);

    // 3. Inactive pages' ink survives (per-page integrity).
    expect(await reloaded.readPageInk('doc-nb', 'page-a')).toEqual(patternBytes(64, 101));
    expect(await reloaded.readPageInk('doc-nb', 'page-c')).toEqual(patternBytes(64, 151));

    // 4. PdfLinked source bytes survive (overlay/LOD without re-importing).
    const pdfBytes = await reloaded.readPdfSourceBytes('doc-nb', 'src-pdf-1');
    expect(pdfBytes).toEqual(patternBytes(512, 131));

    // 5. The catalog entry carries the notebook classification signal.
    const entry = await reloaded.getDocument('doc-nb');
    expect(entry).not.toBeNull();
    const entryMeta = entry!.meta as Record<string, unknown>;
    expect(entryMeta.mode).toBe('notebook');
    expect(entryMeta.pageCount).toBe(3);
  });

  it('a later save on Page 2+ keeps pages consistent (no cross-page overwrite)', async () => {
    const locks = new FakeLockManager();
    const root = new FakeOpfsDir('opfs-root');
    const storage = createWebDocumentStorage({ client: makeStore(locks, root) });
    const notebook = makeNotebook();

    // First save: on Page 1 (activePageIndex 0) — snapshot = page 1 ink.
    const page1Ink = patternBytes(96, 111);
    await storage.saveDocument(
      'doc-consistent',
      {
        title: 'NB',
        manifest: { v: 1 },
        inkBytes: page1Ink,
        meta: buildNotebookDocMeta({
          name: 'NB',
          dimensions: { width: 893, height: 1263 },
          notebook,
        }),
      },
      { includeSources: false }
    );
    await storage.writePageInk('doc-consistent', 'page-b', patternBytes(64, 121));

    // Second save: user switched to Page 2 (index 1) — the save path writes
    // the active page's ink to pages/<activePageId>.ink AND checkpoints it.
    const page2Ink = patternBytes(96, 131);
    await storage.writePageInk('doc-consistent', 'page-b', page2Ink);
    await storage.saveDocument(
      'doc-consistent',
      {
        title: 'NB',
        manifest: { v: 2 },
        inkBytes: page2Ink,
        meta: buildNotebookDocMeta({
          name: 'NB',
          dimensions: { width: 893, height: 1263 },
          notebook: { ...notebook, activePageIndex: 1 },
        }),
      },
      { includeSources: false, truncateWal: true }
    );

    const reloaded = createWebDocumentStorage({ client: makeStore(locks, root) });
    await storage.closeDocument('doc-consistent');
    const loaded = await reloaded.loadDocument('doc-consistent');
    expect(loaded!.inkBytes).toEqual(page2Ink); // active page = page 2
    // Page 1's ink is NOT lost: it was checkpointed as the v1 snapshot and
    // page-b (the page being left) holds the latest bytes.
    expect(await reloaded.readPageInk('doc-consistent', 'page-b')).toEqual(page2Ink);
    const docMeta = await reloaded.readDocumentMeta('doc-consistent');
    expect(extractNotebookFromDocMeta(docMeta!.meta)!.activePageIndex).toBe(1);
  });

  it('readDocumentMeta returns null for missing/corrupt doc-meta (degraded open)', async () => {
    const root = new FakeOpfsDir('opfs-root');
    // Same store instance for the facade + the corruption write (the fake
    // models one sync-access-handle-per-file, like real OPFS).
    const store = makeStore(new FakeLockManager(), root);
    const storage = createWebDocumentStorage({ client: store });
    expect(await storage.readDocumentMeta('doc-ghost')).toBeNull();

    await storage.saveDocument('doc-torn-meta', { title: 'T', manifest: { v: 1 } });
    // Corrupt the doc-meta bytes directly (torn write simulation).
    await store.writeFile('doc-torn-meta', OPFS_DOC_META_FILE, new TextEncoder().encode('{"ti'));
    expect(await storage.readDocumentMeta('doc-torn-meta')).toBeNull();
  });
});