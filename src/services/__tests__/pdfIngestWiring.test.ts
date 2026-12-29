/**
 * TASK-214 — PDF ingest wiring tests (NewCanvasModal "Start from PDF" →
 * ingestPdfFile → notebook meta).
 *
 * Covers the end-to-end contract the DocumentLifecycleManager relies on:
 * - a successful chunked ingest produces the authoritative sourceId/sha256/
 *   pageCount, and `buildNotebookMetaFromOptions` threads them into
 *   `manifest.sources[]` + the PdfLinked seed layer (the layer references the
 *   REAL stored sourceId, not a freshly generated one);
 * - an ingest failure surfaces as a thrown error BEFORE any notebook meta is
 *   built — the caller pattern (try/catch → toast → return) leaves no
 *   half-created document.
 */

import { describe, expect, it } from 'vitest';
import { ingestPdfFile, type PdfIngestFileLike, type PdfIngestStorageLike } from '../pdfIngest';
import { buildNotebookMetaFromOptions } from '../../utils/notebookModel';
import type { NewCanvasOptions } from '../../types/editor';

function patternBytes(size: number, seed = 251): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 7) % seed;
  return out;
}

/** Structural File fake (same shape as the Slice-2 suite). */
class FakePdfFile implements PdfIngestFileLike {
  readonly name: string;
  private readonly data: Uint8Array;
  constructor(data: Uint8Array, name = 'deck.pdf') {
    this.data = data;
    this.name = name;
  }
  get size(): number {
    return this.data.byteLength;
  }
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> } {
    const data = this.data;
    return {
      arrayBuffer: async () => data.slice(start, end).buffer as ArrayBuffer,
    };
  }
}

/** In-memory storage fake recording truncate/append calls. */
class FakeIngestStorage implements PdfIngestStorageLike {
  readonly truncated: Array<{ docId: string; sourceId: string }> = [];
  readonly appended: Array<{ docId: string; sourceId: string; chunk: Uint8Array }> = [];
  private readonly files = new Map<string, Uint8Array>();

  async truncatePdfSource(docId: string, sourceId: string): Promise<void> {
    this.truncated.push({ docId, sourceId });
    this.files.delete(`${docId}/${sourceId}`);
  }

  async appendPdfSource(
    docId: string,
    sourceId: string,
    chunk: Uint8Array,
    _flush = true
  ): Promise<number> {
    const key = `${docId}/${sourceId}`;
    const existing = this.files.get(key) ?? new Uint8Array(0);
    const next = new Uint8Array(existing.byteLength + chunk.byteLength);
    next.set(existing);
    next.set(chunk, existing.byteLength);
    this.files.set(key, next);
    this.appended.push({ docId, sourceId, chunk });
    return next.byteLength;
  }

  getFile(docId: string, sourceId: string): Uint8Array | undefined {
    return this.files.get(`${docId}/${sourceId}`);
  }
}

function makeNotebookOptions(pdfFileName: string, file: PdfIngestFileLike): NewCanvasOptions {
  return {
    name: 'PDF Notebook',
    width: 1654,
    height: 2339,
    dpi: 200,
    aspectRatioPreset: 'custom',
    aspectRatioX: 1654,
    aspectRatioY: 2339,
    lockAspectRatio: false,
    backgroundColor: '#ffffff',
    colorMode: 'color',
    mode: 'notebook',
    pageTemplate: 'blank',
    // NewCanvasPdfSourceSelection.file is typed as the browser File; the
    // structural fake satisfies PdfIngestFileLike (what ingest actually needs).
    pdfSource: { name: pdfFileName, sizeBytes: file.size, file: file as unknown as File },
  };
}

describe('TASK-214 — PDF ingest → notebook meta wiring', () => {
  it('threads the real sourceId/sha256/pageCount into sources[] and the PdfLinked seed', async () => {
    const pdfBytes = patternBytes(3000, 251);
    const file = new FakePdfFile(pdfBytes, 'lecture.pdf');
    const storage = new FakeIngestStorage();
    const options = makeNotebookOptions('lecture.pdf', file);

    // The DocumentLifecycleManager flow: ingest first, then build meta with
    // the authoritative result.
    const ingestResult = await ingestPdfFile({
      docId: 'doc-wiring',
      file,
      storage,
      chunkSize: 1024,
    });

    const built = buildNotebookMetaFromOptions(options, {
      sourceId: ingestResult.id,
      sha256: ingestResult.sha256,
      pageCount: ingestResult.pageCount,
    });

    // sources[] carries the REAL ingest metadata.
    expect(built.meta.sources).toHaveLength(1);
    const source = built.meta.sources[0];
    expect(source.id).toBe(ingestResult.id);
    expect(source.kind).toBe('pdf');
    expect(source.path).toBe(`sources/pdf/${ingestResult.id}.pdf`);
    expect(source.sha256).toBe(ingestResult.sha256);
    expect(source.pageCount).toBe(ingestResult.pageCount);
    expect(source.embed_mode).toBe('full');

    // The PdfLinked seed references the SAME sourceId (not a fresh one).
    expect(built.pdfLinkedLayerSeed).not.toBeNull();
    expect(built.pdfLinkedLayerSeed!.sourceId).toBe(ingestResult.id);
    expect(built.pdfLinkedLayerSeed!.pageIndex).toBe(0);
    expect(built.pdfLinkedLayerSeed!.renderBg).toBe('opaque');

    // The stored bytes are the full file (chunked reassembly).
    const stored = storage.getFile('doc-wiring', ingestResult.id);
    expect(stored).toBeDefined();
    expect(Array.from(stored!)).toEqual(Array.from(pdfBytes));
  });

  it('ingest failure surfaces before any notebook meta is built (no half-created doc)', async () => {
    const emptyFile = new FakePdfFile(new Uint8Array(0), 'empty.pdf');
    const storage = new FakeIngestStorage();
    const options = makeNotebookOptions('empty.pdf', emptyFile);

    // Mirror the caller's try/catch: the ingest throws, so buildNotebookMeta
    // is never reached and no document/meta is produced.
    let metaBuilt = false;
    let surfacedError: Error | null = null;
    try {
      const ingestResult = await ingestPdfFile({
        docId: 'doc-fail',
        file: emptyFile,
        storage,
      });
      buildNotebookMetaFromOptions(options, {
        sourceId: ingestResult.id,
        sha256: ingestResult.sha256,
        pageCount: ingestResult.pageCount,
      });
      metaBuilt = true;
    } catch (err) {
      surfacedError = err instanceof Error ? err : new Error(String(err));
    }

    expect(metaBuilt).toBe(false);
    expect(surfacedError).not.toBeNull();
    expect(surfacedError!.message).toMatch(/empty/i);
    // No bytes were written for the failed ingest.
    expect(storage.appended).toHaveLength(0);
  });

  it('metadata-only path (no file) still works — blank notebook is unaffected', () => {
    const options: NewCanvasOptions = {
      name: 'Blank Notebook',
      width: 1654,
      height: 2339,
      dpi: 200,
      aspectRatioPreset: 'custom',
      aspectRatioX: 1654,
      aspectRatioY: 2339,
      lockAspectRatio: false,
      backgroundColor: '#ffffff',
      colorMode: 'color',
      mode: 'notebook',
      pageTemplate: 'grid',
      pdfSource: null,
    };
    const built = buildNotebookMetaFromOptions(options);
    expect(built.meta.sources).toHaveLength(0);
    expect(built.pdfLinkedLayerSeed).toBeNull();
    expect(built.meta.pages[0].template).toBe('grid');
  });
});