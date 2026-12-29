/**
 * TASK-214 (Slice 2) — chunked PDF ingest tests: File.slice chunking +
 * reassembly, streaming sha256 (cross-checked against crypto.subtle and the
 * FIPS 180-4 vector), the NoteinkSourceMeta-shaped sources[] contract,
 * best-effort page-count scanning (including chunk-boundary straddle and
 * carry-region double-count cases), the compressed object-stream page-count
 * fallback, progress reporting and input validation.
 */

import { describe, expect, it } from 'vitest';
import { PDFDocument, degrees } from 'pdf-lib';
import {
  PDF_INGEST_DEFAULT_CHUNK_SIZE,
  PDF_PAGE_COUNT_FALLBACK_MAX_BYTES,
  estimatePdfPageCount,
  ingestPdfFile,
  type PdfIngestFileLike,
  type PdfIngestStorageLike,
} from '../pdfIngest';

function patternBytes(size: number, seed = 251): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 7) % seed;
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice());
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Structural File fake with slice-call observability. */
class FakePdfFile implements PdfIngestFileLike {
  readonly name: string;
  private readonly data: Uint8Array;
  readonly sliceCalls: Array<{ start: number; end: number }> = [];

  constructor(data: Uint8Array, name = 'deck.pdf') {
    this.data = data;
    this.name = name;
  }

  get size(): number {
    return this.data.byteLength;
  }

  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> } {
    this.sliceCalls.push({ start, end });
    const data = this.data;
    return {
      arrayBuffer: async () => data.slice(start, end).buffer as ArrayBuffer,
    };
  }
}

/** In-memory PdfIngestStorageLike recording truncate/append calls. */
class FakeIngestStorage implements PdfIngestStorageLike {
  readonly truncated: Array<{ docId: string; sourceId: string }> = [];
  readonly appended: Array<{ docId: string; sourceId: string; chunk: Uint8Array }> = [];
  private readonly files = new Map<string, Uint8Array>();

  async truncatePdfSource(docId: string, sourceId: string): Promise<void> {
    this.truncated.push({ docId, sourceId });
    this.files.delete(`${docId}\u0000${sourceId}`);
  }

  async appendPdfSource(
    docId: string,
    sourceId: string,
    chunk: Uint8Array,
    _flush?: boolean
  ): Promise<number> {
    this.appended.push({ docId, sourceId, chunk: chunk.slice() });
    const key = `${docId}\u0000${sourceId}`;
    const prev = this.files.get(key) ?? new Uint8Array(0);
    const next = new Uint8Array(prev.byteLength + chunk.byteLength);
    next.set(prev);
    next.set(chunk, prev.byteLength);
    this.files.set(key, next);
    return next.byteLength;
  }

  storedBytes(docId: string, sourceId: string): Uint8Array {
    return this.files.get(`${docId}\u0000${sourceId}`) ?? new Uint8Array(0);
  }
}

/** Minimal PDF-like byte string for the structural page-count scan. */
function syntheticPdf(options: {
  pages?: number;
  count?: number | null;
}): Uint8Array {
  const parts: string[] = ['%PDF-1.4\n'];
  if (options.count !== null && options.count !== undefined) {
    parts.push(`1 0 obj\n<< /Type /Pages /Count ${options.count} /Kids [2 0 R] >>\nendobj\n`);
  } else {
    parts.push('1 0 obj\n<< /Type /Pages /Kids [2 0 R] >>\nendobj\n');
  }
  const pages = options.pages ?? 0;
  for (let i = 0; i < pages; i++) {
    parts.push(`${i + 2} 0 obj\n<< /Type /Page /Parent 1 0 R >>\nendobj\n`);
  }
  parts.push('trailer\n<< /Root 1 0 R >>\n%%EOF\n');
  return new TextEncoder().encode(parts.join(''));
}

describe('pdfIngest — chunked streaming', () => {
  it('streams the file in File.slice chunks and reassembles the exact bytes', async () => {
    const data = patternBytes(10_000);
    const file = new FakePdfFile(data);
    const storage = new FakeIngestStorage();

    const result = await ingestPdfFile({
      docId: 'doc-ingest',
      file,
      storage,
      chunkSize: 4096,
    });

    expect(file.sliceCalls).toEqual([
      { start: 0, end: 4096 },
      { start: 4096, end: 8192 },
      { start: 8192, end: 10_000 },
    ]);
    expect(storage.appended).toHaveLength(3);
    expect(Array.from(storage.storedBytes('doc-ingest', result.id))).toEqual(
      Array.from(data)
    );
    // Fresh target: truncated once, before the appends.
    expect(storage.truncated).toHaveLength(1);
    expect(storage.truncated[0]).toEqual({ docId: 'doc-ingest', sourceId: result.id });
  });

  it('works with a real browser File (Node 26 File)', async () => {
    const data = patternBytes(5000, 199);
    const file = new File([data.slice().buffer as ArrayBuffer], 'real.pdf');
    const storage = new FakeIngestStorage();

    const result = await ingestPdfFile({
      docId: 'doc-real',
      file,
      storage,
      chunkSize: 2048,
    });

    expect(result.sha256).toBe(await sha256Hex(data));
    expect(Array.from(storage.storedBytes('doc-real', result.id))).toEqual(
      Array.from(data)
    );
    expect(result.title).toBe('real');
  });

  it('re-ingesting the same sourceId starts fresh (truncate before append)', async () => {
    const storage = new FakeIngestStorage();
    await ingestPdfFile({
      docId: 'doc-re',
      file: new FakePdfFile(patternBytes(500, 1)),
      storage,
      sourceId: 'src-r',
    });
    await ingestPdfFile({
      docId: 'doc-re',
      file: new FakePdfFile(patternBytes(200, 2)),
      storage,
      sourceId: 'src-r',
    });
    expect(storage.storedBytes('doc-re', 'src-r').byteLength).toBe(200);
    expect(storage.truncated).toHaveLength(2);
  });

  it('uses the 1 MiB default chunk size', async () => {
    expect(PDF_INGEST_DEFAULT_CHUNK_SIZE).toBe(1024 * 1024);
    const data = patternBytes(3 * 1024 * 1024);
    const file = new FakePdfFile(data);
    const storage = new FakeIngestStorage();
    await ingestPdfFile({ docId: 'doc-default-chunk', file, storage });
    expect(file.sliceCalls).toHaveLength(3);
    expect(file.sliceCalls[0]).toEqual({ start: 0, end: 1024 * 1024 });
  });
});

describe('pdfIngest — streaming sha256', () => {
  it('matches crypto.subtle across chunk sizes (hash correctness under splits)', async () => {
    const data = patternBytes(50_000, 7);
    for (const chunkSize of [1, 63, 64, 65, 4096]) {
      const storage = new FakeIngestStorage();
      const result = await ingestPdfFile({
        docId: 'doc-hash',
        file: new FakePdfFile(data),
        storage,
        chunkSize,
      });
      expect(result.sha256).toBe(await sha256Hex(data));
    }
  });

  it('matches the FIPS 180-4 test vector for "abc"', async () => {
    const data = new TextEncoder().encode('abc');
    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-vector',
      file: new FakePdfFile(data, 'v.pdf'),
      storage,
      chunkSize: 1,
    });
    expect(result.sha256).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });
});

describe('pdfIngest — sources[] metadata contract', () => {
  it('returns the NoteinkSourceMeta-shaped entry', async () => {
    const data = syntheticPdf({ pages: 3, count: 3 });
    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-meta',
      file: new FakePdfFile(data, 'Slide Deck.pdf'),
      storage,
    });

    expect(result.kind).toBe('pdf');
    expect(result.id).toMatch(/^src-/);
    expect(result.path).toBe(`sources/pdf/${result.id}.pdf`);
    expect(result.embed_mode).toBe('full');
    expect(result.title).toBe('Slide Deck');
    expect(result.pageCount).toBe(3);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('honors explicit sourceId/title/pageCount overrides', async () => {
    const data = syntheticPdf({ pages: 2, count: 2 });
    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-override',
      file: new FakePdfFile(data),
      storage,
      sourceId: 'src-custom',
      title: 'Custom Title',
      pageCount: 42,
    });
    expect(result.id).toBe('src-custom');
    expect(result.path).toBe('sources/pdf/src-custom.pdf');
    expect(result.title).toBe('Custom Title');
    // Authoritative override wins over the structural scan.
    expect(result.pageCount).toBe(42);
  });

  it('fires onProgress per durable chunk', async () => {
    const data = patternBytes(1000);
    const storage = new FakeIngestStorage();
    const progress: Array<[number, number]> = [];
    await ingestPdfFile({
      docId: 'doc-progress',
      file: new FakePdfFile(data),
      storage,
      chunkSize: 400,
      onProgress: (written, total) => progress.push([written, total]),
    });
    expect(progress).toEqual([
      [400, 1000],
      [800, 1000],
      [1000, 1000],
    ]);
  });
});

describe('pdfIngest — best-effort page count', () => {
  it('counts uncompressed /Type /Page objects', () => {
    expect(estimatePdfPageCount(syntheticPdf({ pages: 5, count: null }))).toBe(5);
  });

  it('prefers the page-tree /Count when page objects are compressed away', () => {
    // pages: 0 → no /Type /Page tokens; /Count 7 present.
    expect(estimatePdfPageCount(syntheticPdf({ pages: 0, count: 7 }))).toBe(7);
  });

  it('does not confuse the /Pages root with a /Page object', () => {
    expect(estimatePdfPageCount(syntheticPdf({ pages: 0, count: null }))).toBe(0);
  });

  it('counts a /Type /Page token straddling a chunk boundary exactly once', async () => {
    // Token occupies bytes 59..69 with chunkSize 64 → straddles chunks 1/2.
    // (Trailing space gives the `\b` word boundary after "Page".)
    const data = new TextEncoder().encode(
      'x'.repeat(59) + '/Type /Page ' + 'y'.repeat(99)
    );
    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-straddle',
      file: new FakePdfFile(data),
      storage,
      chunkSize: 64,
    });
    expect(result.pageCount).toBe(1);
  });

  it('does not double-count a token fully inside the carry region', async () => {
    // Token 1 ends at byte 61 (inside chunk 1 and the carry window); token 2
    // starts at byte 64 (chunk 2). Correct total: 2, not 3.
    const data = new TextEncoder().encode(
      'x'.repeat(50) + '/Type /Page ' + 'zz' + '/Type /Page ' + 'y'.repeat(50)
    );
    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-carry',
      file: new FakePdfFile(data),
      storage,
      chunkSize: 64,
    });
    expect(result.pageCount).toBe(2);
  });
});

describe('pdfIngest — compressed object-stream page-count fallback', () => {
  /**
   * TASK-214 smoke-test finding #2: pdf-lib's default save packs the page
   * tree into `/Type /ObjStm` object streams, so the structural scan sees
   * zero pages ("0p" badge). The ingest must recover the real count.
   */
  it('recovers the real page count for pdf-lib default-saved PDFs (useObjectStreams: true)', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    doc.addPage([595, 842]);
    const bytes = await doc.save(); // default: object streams on

    // The structural scan alone is blind to this layout — that is the bug.
    expect(estimatePdfPageCount(bytes)).toBe(0);

    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-objstm',
      file: new FakePdfFile(bytes, 'compressed.pdf'),
      storage,
    });
    expect(result.pageCount).toBe(2);
  });

  it('keeps the structural scan result when pages are visible uncompressed', async () => {
    const data = syntheticPdf({ pages: 2, count: 2 });
    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-uncompressed',
      file: new FakePdfFile(data),
      storage,
    });
    expect(result.pageCount).toBe(2);
  });

  it('leaves pageCount 0 when PDF-looking bytes fail to parse', async () => {
    const data = new TextEncoder().encode('%PDF-1.7\n' + 'not a real pdf'.repeat(64));
    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-garbage',
      file: new FakePdfFile(data),
      storage,
    });
    expect(result.pageCount).toBe(0);
  });

  it('skips the fallback above the 50 MiB cap (streaming memory bound)', async () => {
    // A file that claims to exceed the cap keeps the scan's best-effort
    // value even when the bytes it does contain would parse.
    class OversizedFakeFile extends FakePdfFile {
      override get size(): number {
        return PDF_PAGE_COUNT_FALLBACK_MAX_BYTES + 1;
      }
    }
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    const bytes = await doc.save();

    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-oversized',
      file: new OversizedFakeFile(bytes, 'huge.pdf'),
      storage,
      chunkSize: PDF_INGEST_DEFAULT_CHUNK_SIZE,
    });
    // ObjStm layout + cap → no fallback → structural scan stands at 0.
    expect(result.pageCount).toBe(0);
  });
});

describe('pdfIngest — per-page dimensions (TASK-214 follow-up)', () => {
  it('extracts mixed MediaBox sizes in points from a pdf-lib document', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595.28, 841.89]); // A4 portrait
    doc.addPage([841.89, 595.28]); // A4 landscape
    const bytes = await doc.save();

    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-dims',
      file: new FakePdfFile(bytes, 'mixed.pdf'),
      storage,
    });
    expect(result.pageCount).toBe(2);
    expect(result.pageDimensions).toEqual([
      { width: 595.28, height: 841.89 },
      { width: 841.89, height: 595.28 },
    ]);
  });

  it('swaps width/height for /Rotate 90 pages so dims match the rendered bitmap', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([595.28, 841.89]);
    page.setRotation(degrees(90));
    const bytes = await doc.save();

    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-rot',
      file: new FakePdfFile(bytes, 'rot.pdf'),
      storage,
    });
    expect(result.pageDimensions).toEqual([{ width: 841.89, height: 595.28 }]);
  });

  it('returns null dims with an explicit pageCount override (no pdf-lib load)', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    const bytes = await doc.save();

    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-override-dims',
      file: new FakePdfFile(bytes, 'p.pdf'),
      storage,
      pageCount: 1,
    });
    expect(result.pageCount).toBe(1);
    expect(result.pageDimensions).toBeNull();
  });

  it('returns null dims when the bytes fail to parse', async () => {
    const data = new TextEncoder().encode('%PDF-1.7\n' + 'not a real pdf'.repeat(64));
    const storage = new FakeIngestStorage();
    const result = await ingestPdfFile({
      docId: 'doc-garbage-dims',
      file: new FakePdfFile(data),
      storage,
    });
    expect(result.pageDimensions).toBeNull();
  });
});

describe('pdfIngest — input validation', () => {
  const data = patternBytes(100);

  it('rejects empty docId, empty file, bad chunkSize and bad pageCount', async () => {
    const storage = new FakeIngestStorage();
    await expect(
      ingestPdfFile({ docId: '   ', file: new FakePdfFile(data), storage })
    ).rejects.toThrow(/docId/);
    await expect(
      ingestPdfFile({ docId: 'd', file: new FakePdfFile(new Uint8Array(0)), storage })
    ).rejects.toThrow(/empty/i);
    await expect(
      ingestPdfFile({ docId: 'd', file: new FakePdfFile(data), storage, chunkSize: 0 })
    ).rejects.toThrow(/chunkSize/);
    await expect(
      ingestPdfFile({ docId: 'd', file: new FakePdfFile(data), storage, pageCount: -1 })
    ).rejects.toThrow(/pageCount/);
    await expect(
      ingestPdfFile({ docId: 'd', file: new FakePdfFile(data), storage, pageCount: 1.5 })
    ).rejects.toThrow(/pageCount/);
  });
});