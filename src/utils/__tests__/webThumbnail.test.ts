/**
 * TASK-214 — Page-1 thumbnail tests (web OPFS thumbnails for Recent Projects).
 *
 * Coverage:
 *   - pure helpers: downscaleRgbaBox (box average + ~320px cap), PNG
 *     encode/decode round-trip, bytesToDataUrl;
 *   - `preview.png` extraction from `.ink` v2 ZIP bytes (the zero-WASM-change
 *     ink-only thumbnail source);
 *   - capture orchestration: PDFium Page-1 render → ink preview → canvas
 *     fallback, in order;
 *   - the Page-1 guard: saving while viewing Page 2+ NEVER overwrites an
 *     existing Page-1 cover (first-cover bootstrap when none exists);
 *   - OPFS thumbnail round-trip (saveThumbnail/readThumbnail + catalog entry).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import {
  THUMBNAIL_MAX_EDGE,
  bytesToDataUrl,
  capturePageOneThumbnail,
  captureSaveThumbnail,
  decodePngToRgba,
  downscaleRgbaBox,
  encodeRgbaToPng,
  extractInkPreviewPng,
} from '../webThumbnail';
import { OpfsDocumentStore, type OpfsCoreDeps } from '../webStorage/opfsCore';
import { createWebDocumentStorage } from '../webStorage/webDocumentStorage';
import { OPFS_THUMBNAIL_FILE } from '../webStorage/types';
import { resetCatalogDbCache } from '../webStorage/catalog';
import {
  FakeIDBFactory,
  FakeLockManager,
  FakeOpfsDir,
} from '../webStorage/__tests__/fakes';
import type { NotebookDocumentMeta } from '../../types/editor';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeRgba(width: number, height: number, fill: [number, number, number, number]): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    buf[i * 4] = fill[0];
    buf[i * 4 + 1] = fill[1];
    buf[i * 4 + 2] = fill[2];
    buf[i * 4 + 3] = fill[3];
  }
  return buf;
}

/** Synthetic `.ink` v2 ZIP carrying a `preview.png` entry (Rust convention). */
function makeInkBytesWithPreview(previewPng: Uint8Array): Uint8Array {
  return zipSync({
    'manifest.json': strToU8(JSON.stringify({ format: 'ink-v2', name: 'Test' })),
    'preview.png': previewPng,
    'layers/layer-1.bin': new Uint8Array([1, 2, 3]),
  });
}

function makeNotebook(activePageIndex: number): NotebookDocumentMeta {
  return {
    format: 'noteink-v1',
    schema_version: 1,
    name: 'NB',
    pages: [
      { id: 'page-a', dimensions: { width: 893, height: 1263 }, ink: 'layers/page-a.json' },
      { id: 'page-b', dimensions: { width: 893, height: 1263 }, ink: 'layers/page-b.json' },
    ],
    sources: [{ id: 'src-1', kind: 'pdf', path: 'sources/pdf/src-1.pdf', pageCount: 2 }],
    activePageIndex,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('webThumbnail — downscaleRgbaBox', () => {
  it('passes images at or below the cap through untouched', () => {
    const rgba = makeRgba(100, 50, [10, 20, 30, 255]);
    const out = downscaleRgbaBox(rgba, 100, 50);
    expect(out.width).toBe(100);
    expect(out.height).toBe(50);
    expect(out.rgba).toBe(rgba); // same reference — no copy needed
  });

  it('caps the max edge at ~320px preserving aspect ratio', () => {
    const rgba = makeRgba(1280, 720, [200, 100, 50, 255]);
    const out = downscaleRgbaBox(rgba, 1280, 720);
    expect(Math.max(out.width, out.height)).toBeLessThanOrEqual(THUMBNAIL_MAX_EDGE);
    expect(out.width).toBe(320);
    expect(out.height).toBe(180); // 720 * (320/1280) = 180
  });

  it('box-averages: a uniform image stays uniform, a half/half image averages', () => {
    // Uniform red → uniform red after downscale.
    const uniform = makeRgba(640, 640, [255, 0, 0, 255]);
    const uOut = downscaleRgbaBox(uniform, 640, 640);
    expect([uOut.rgba[0], uOut.rgba[1], uOut.rgba[2], uOut.rgba[3]]).toEqual([255, 0, 0, 255]);

    // 2x2: top row white, bottom row black → 1x1 gray.
    const half = new Uint8Array(2 * 2 * 4);
    for (let x = 0; x < 2; x++) {
      // row 0 white
      half[x * 4] = 255; half[x * 4 + 1] = 255; half[x * 4 + 2] = 255; half[x * 4 + 3] = 255;
      // row 1 black
      const b = (2 + x) * 4;
      half[b] = 0; half[b + 1] = 0; half[b + 2] = 0; half[b + 3] = 255;
    }
    const hOut = downscaleRgbaBox(half, 2, 2, 1);
    expect(hOut.width).toBe(1);
    expect(hOut.height).toBe(1);
    expect(hOut.rgba[0]).toBe(128); // round((255+0)/2)
    expect(hOut.rgba[3]).toBe(255);
  });
});

describe('webThumbnail — PNG encode/decode round-trip', () => {
  it('encodeRgbaToPng → decodePngToRgba preserves pixels', () => {
    const width = 7;
    const height = 5;
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4] = (i * 13) % 256;
      rgba[i * 4 + 1] = (i * 29) % 256;
      rgba[i * 4 + 2] = (i * 47) % 256;
      rgba[i * 4 + 3] = 255;
    }
    const png = encodeRgbaToPng(rgba, width, height);
    // PNG signature.
    expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const decoded = decodePngToRgba(png);
    expect(decoded).not.toBeNull();
    expect(decoded!.width).toBe(width);
    expect(decoded!.height).toBe(height);
    expect(Array.from(decoded!.rgba)).toEqual(Array.from(rgba));
  });

  it('decodePngToRgba rejects non-PNG input gracefully', () => {
    expect(decodePngToRgba(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(decodePngToRgba(new Uint8Array(0))).toBeNull();
    // ZIP magic is not a PNG.
    expect(decodePngToRgba(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]))).toBeNull();
  });

  it('bytesToDataUrl encodes known bytes', () => {
    const url = bytesToDataUrl(new Uint8Array([1, 2, 3]), 'image/png');
    expect(url.startsWith('data:image/png;base64,')).toBe(true);
    // btoa([1,2,3]) === 'AQID'
    expect(url).toBe('data:image/png;base64,AQID');
  });
});

describe('webThumbnail — extractInkPreviewPng', () => {
  it('extracts preview.png from .ink v2 ZIP bytes', () => {
    const preview = encodeRgbaToPng(makeRgba(4, 4, [1, 2, 3, 255]), 4, 4);
    const ink = makeInkBytesWithPreview(preview);
    const extracted = extractInkPreviewPng(ink);
    expect(extracted).not.toBeNull();
    expect(Array.from(extracted!)).toEqual(Array.from(preview));
  });

  it('returns null for non-ZIP bytes and ZIPs without preview.png', () => {
    expect(extractInkPreviewPng(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    const noPreview = zipSync({ 'manifest.json': strToU8('{}') });
    expect(extractInkPreviewPng(noPreview)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Capture orchestration
// ---------------------------------------------------------------------------

describe('webThumbnail — capturePageOneThumbnail source order', () => {
  it('PDF notebooks render Page 1 from PDFium (fake tile), downscaled to PNG', async () => {
    const notebook = makeNotebook(0);
    // 640x400 RGBA tile → capped to 320x200.
    const tileRgba = makeRgba(640, 400, [10, 200, 30, 255]);
    const bytes = await capturePageOneThumbnail('doc-pdf', {
      notebook,
      deps: {
        renderPdfTile: async (_docId, _sourceId, pageIndex) => {
          expect(pageIndex).toBe(0); // always Page 1
          return { rgba: tileRgba, width: 640, height: 400 };
        },
      },
    });
    expect(bytes).not.toBeNull();
    const decoded = decodePngToRgba(bytes!);
    expect(decoded!.width).toBe(320);
    expect(decoded!.height).toBe(200);
    expect([decoded!.rgba[0], decoded!.rgba[1], decoded!.rgba[2]]).toEqual([10, 200, 30]);
  });

  it('ink-only docs extract preview.png from the .ink bytes (no canvas needed)', async () => {
    const preview = encodeRgbaToPng(makeRgba(400, 400, [7, 8, 9, 255]), 400, 400);
    const ink = makeInkBytesWithPreview(preview);
    let canvasCalled = false;
    const bytes = await capturePageOneThumbnail('doc-ink', {
      notebook: null,
      inkBytes: ink,
      deps: {
        captureCanvas: () => {
          canvasCalled = true;
          return null;
        },
      },
    });
    expect(canvasCalled).toBe(false); // preview.png wins — no canvas readback
    const decoded = decodePngToRgba(bytes!);
    expect(decoded!.width).toBe(320); // 400 → capped
    expect(decoded!.height).toBe(320);
    expect([decoded!.rgba[0], decoded!.rgba[1], decoded!.rgba[2]]).toEqual([7, 8, 9]);
  });

  it('falls back to canvas capture when no preview.png is present', async () => {
    const inkWithoutPreview = zipSync({ 'manifest.json': strToU8('{}') });
    const canvasRgba = makeRgba(200, 100, [50, 60, 70, 255]);
    const bytes = await capturePageOneThumbnail('doc-canvas', {
      notebook: null,
      inkBytes: inkWithoutPreview,
      deps: {
        captureCanvas: () => ({ rgba: canvasRgba, width: 200, height: 100 }),
      },
    });
    expect(bytes).not.toBeNull();
    const decoded = decodePngToRgba(bytes!);
    expect(decoded!.width).toBe(200); // below cap — untouched
    expect(decoded!.height).toBe(100);
  });

  it('returns null when every source is unavailable', async () => {
    const bytes = await capturePageOneThumbnail('doc-empty', {
      notebook: null,
      inkBytes: null,
      deps: { captureCanvas: () => null },
    });
    expect(bytes).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Page-1 guard
// ---------------------------------------------------------------------------

describe('webThumbnail — Page-1 guard (captureSaveThumbnail)', () => {
  const existingCover = encodeRgbaToPng(makeRgba(2, 2, [111, 222, 33, 255]), 2, 2);

  it('viewing Page 1 refreshes the cover', async () => {
    let probed = false;
    const bytes = await captureSaveThumbnail('doc-guard-1', {
      notebook: makeNotebook(0),
      inkBytes: makeInkBytesWithPreview(encodeRgbaToPng(makeRgba(8, 8, [1, 2, 3, 255]), 8, 8)),
      deps: {
        readExistingThumbnail: async () => {
          probed = true;
          return existingCover;
        },
      },
    });
    expect(bytes).not.toBeNull(); // refreshed, not kept
    expect(probed).toBe(false); // Page 1 → no probe needed, straight capture
  });

  it('viewing Page 2+ NEVER overwrites an existing Page-1 cover', async () => {
    const bytes = await captureSaveThumbnail('doc-guard-2', {
      notebook: makeNotebook(1),
      inkBytes: makeInkBytesWithPreview(encodeRgbaToPng(makeRgba(8, 8, [1, 2, 3, 255]), 8, 8)),
      deps: {
        readExistingThumbnail: async () => existingCover,
      },
    });
    expect(bytes).toBeNull(); // existing Page-1 cover kept untouched
  });

  it('viewing Page 2+ bootstraps a first cover when none exists yet', async () => {
    const bytes = await captureSaveThumbnail('doc-guard-3', {
      notebook: makeNotebook(1),
      inkBytes: makeInkBytesWithPreview(encodeRgbaToPng(makeRgba(8, 8, [1, 2, 3, 255]), 8, 8)),
      deps: {
        readExistingThumbnail: async () => null,
      },
    });
    expect(bytes).not.toBeNull(); // first-cover bootstrap
  });

  it('plain canvases (no notebook) always refresh', async () => {
    const bytes = await captureSaveThumbnail('doc-guard-4', {
      notebook: null,
      inkBytes: makeInkBytesWithPreview(encodeRgbaToPng(makeRgba(8, 8, [1, 2, 3, 255]), 8, 8)),
      deps: {
        readExistingThumbnail: async () => existingCover,
      },
    });
    expect(bytes).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// OPFS thumbnail round-trip (storage level)
// ---------------------------------------------------------------------------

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

describe('webThumbnail — OPFS thumbnail round-trip', () => {
  it('saveThumbnail writes thumbnail.png + catalog entry; readThumbnail returns it', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const deps: OpfsCoreDeps = {
      getRootDirectory: async () => root,
      locks: new FakeLockManager(),
      now: (() => {
        let t = 1_700_000_000_000;
        return () => (t += 1000);
      })(),
    };
    const storage = createWebDocumentStorage({ client: new OpfsDocumentStore(deps) });

    // A document exists first (catalog entry with title/meta).
    await storage.saveDocument('doc-thumb', {
      title: 'Thumb Doc',
      manifest: { v: 1 },
      meta: { mode: 'notebook', pageCount: 2 },
    });

    const thumb = encodeRgbaToPng(makeRgba(320, 200, [12, 34, 56, 255]), 320, 200);
    await storage.saveThumbnail('doc-thumb', thumb);

    // Raw file + catalog entry both carry the thumbnail.
    const raw = await storage.readThumbnail('doc-thumb');
    expect(raw).not.toBeNull();
    expect(Array.from(raw!)).toEqual(Array.from(thumb));
    const entry = await storage.getDocument('doc-thumb');
    expect(entry!.thumbnail).not.toBeNull();
    expect(Array.from(entry!.thumbnail!)).toEqual(Array.from(thumb));
    // Title/meta preserved by the standalone thumbnail write.
    expect(entry!.title).toBe('Thumb Doc');
    expect(entry!.meta).toEqual({ mode: 'notebook', pageCount: 2 });

    // The thumbnail file lives at the OPFS convention path.
    const store = new OpfsDocumentStore(deps);
    const onDisk = await store.readFile('doc-thumb', OPFS_THUMBNAIL_FILE);
    expect(onDisk).not.toBeNull();

    // A save WITHOUT a thumbnail payload keeps the stored one (fallback).
    await storage.saveDocument('doc-thumb', { title: 'Thumb Doc', manifest: { v: 2 } });
    const afterSave = await storage.readThumbnail('doc-thumb');
    expect(Array.from(afterSave!)).toEqual(Array.from(thumb));
  });

  it('readThumbnail returns null for documents without a thumbnail', async () => {
    const root = new FakeOpfsDir('opfs-root');
    const deps: OpfsCoreDeps = {
      getRootDirectory: async () => root,
      locks: new FakeLockManager(),
      now: (() => {
        let t = 1_700_000_000_000;
        return () => (t += 1000);
      })(),
    };
    const storage = createWebDocumentStorage({ client: new OpfsDocumentStore(deps) });
    await storage.saveDocument('doc-nothumb', { title: 'No Thumb', manifest: { v: 1 } });
    expect(await storage.readThumbnail('doc-nothumb')).toBeNull();
    expect(await storage.readThumbnail('doc-ghost')).toBeNull();
  });
});