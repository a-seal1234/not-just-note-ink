/**
 * TASK-214 (task 3) — notebook page switching orchestration tests.
 *
 * All engine/storage seams are injected fakes (no DOM, OPFS, or WASM
 * engine): the flow contract is persist-outgoing → restore-incoming
 * (snapshot or fresh blank) → bind PDF background (first visit only) →
 * advance the notebook meta.
 */
import { describe, expect, it, vi } from 'vitest';
import { switchNotebookPage } from '../notebookPageSwitch';
import type { NotebookPageSwitchParams } from '../notebookPageSwitch';
import type { NotebookDocumentMeta } from '../../types/editor';
import type { NativeOpenDocumentResult } from '../../utils/nativeEngineBridge';

type Seams = Pick<
  NotebookPageSwitchParams,
  | 'serializeInk'
  | 'writePageInk'
  | 'readPageInk'
  | 'openInkBytes'
  | 'closeDocument'
  | 'createDocument'
  | 'addLayer'
>;

function makeSeams(overrides: Partial<Seams> = {}): Seams {
  return {
    serializeInk: vi.fn(async () => new Uint8Array([1, 2, 3, 4])),
    writePageInk: vi.fn(async () => undefined),
    readPageInk: vi.fn(async () => null),
    openInkBytes: vi.fn(async () => null),
    closeDocument: vi.fn(async () => true),
    createDocument: vi.fn(async () => null),
    addLayer: vi.fn(async () => null),
    ...overrides,
  };
}

function makeNotebook(overrides: Partial<NotebookDocumentMeta> = {}): NotebookDocumentMeta {
  return {
    format: 'noteink-v1',
    schema_version: 1,
    name: 'Test Notebook',
    pages: [
      { id: 'page-a', dimensions: { width: 893, height: 1263 }, ink: 'layers/page-a.json' },
      { id: 'page-b', dimensions: { width: 1263, height: 893 }, ink: 'layers/page-b.json' },
    ],
    sources: [
      { id: 'src-1', kind: 'pdf', path: 'sources/pdf/src-1.pdf', pageCount: 2 },
    ],
    activePageIndex: 0,
    ...overrides,
  };
}

function makeSnapshot(
  layers: Array<Record<string, unknown>>,
  dimensions: { width: number; height: number }
): NativeOpenDocumentResult {
  return {
    doc: {
      id: 'doc-1',
      name: 'Test Notebook',
      dimensions: { ...dimensions, dpi: 108 },
      colorMode: 'color',
      defaultToneFrequency: 60,
      layers: layers as never,
      activeLayerId: 'layer-1-doc-1',
      history: { entries: [], index: 0, canUndo: false, canRedo: false },
      workTimeMs: 0,
    },
    previewDataUrl: null,
    sourceFormat: 'ink',
  };
}

const blankSnapshot = {
  id: 'doc-1',
  name: 'Test Notebook',
  dimensions: { width: 1263, height: 893, dpi: 108 },
  colorMode: 'color' as const,
  defaultToneFrequency: 60,
  layers: [],
  activeLayerId: 'layer-1-doc-1',
  history: { entries: [], index: 0, canUndo: false, canRedo: false },
  workTimeMs: 0,
};

describe('switchNotebookPage — guards', () => {
  it('no-ops on the same index or an out-of-range index', async () => {
    const seams = makeSeams();
    const notebook = makeNotebook();
    const same = await switchNotebookPage({
      docId: 'doc-1',
      notebook,
      targetIndex: 0,
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      ...seams,
    });
    expect(same.switched).toBe(false);
    expect(seams.serializeInk).not.toHaveBeenCalled();

    const oob = await switchNotebookPage({
      docId: 'doc-1',
      notebook,
      targetIndex: 5,
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      ...seams,
    });
    expect(oob.switched).toBe(false);
  });

  it('switches when the meta already points at the target (explicit currentIndex)', async () => {
    // Regression: the layer-tree sync hook's meta update IS the switch
    // trigger — by run time `notebook.activePageIndex` already equals the
    // target. Without an explicit currentIndex the guard would treat the
    // switch as a no-op and the page would never change (found via headless
    // browser verification).
    const seams = makeSeams({ createDocument: vi.fn(async () => blankSnapshot) });
    const notebook = makeNotebook({ activePageIndex: 1 }); // meta already advanced
    const result = await switchNotebookPage({
      docId: 'doc-1',
      notebook,
      targetIndex: 1,
      currentIndex: 0, // engine still shows page 0
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      ...seams,
    });
    expect(result.switched).toBe(true);
    expect(seams.serializeInk).toHaveBeenCalledWith('doc-1');
    expect(seams.writePageInk).toHaveBeenCalledWith('doc-1', 'page-a', expect.any(Uint8Array));
    expect(result.notebook.activePageIndex).toBe(1);
  });
});

describe('switchNotebookPage — outgoing page persistence', () => {
  it('serializes the engine doc and stores it under the OUTGOING page id', async () => {
    const seams = makeSeams({ createDocument: vi.fn(async () => blankSnapshot) });
    const result = await switchNotebookPage({
      docId: 'doc-1',
      notebook: makeNotebook(),
      targetIndex: 1,
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      ...seams,
    });
    expect(seams.serializeInk).toHaveBeenCalledWith('doc-1');
    expect(seams.writePageInk).toHaveBeenCalledWith(
      'doc-1',
      'page-a',
      new Uint8Array([1, 2, 3, 4])
    );
    expect(result.switched).toBe(true);
    expect(result.notebook.activePageIndex).toBe(1);
  });

  it('aborts (no switch) when serialization fails', async () => {
    const seams = makeSeams({
      serializeInk: vi.fn(async () => {
        throw new Error('engine busy');
      }),
    });
    const failed = await switchNotebookPage({
      docId: 'doc-1',
      notebook: makeNotebook(),
      targetIndex: 1,
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      ...seams,
    });
    expect(failed.switched).toBe(false);
    expect(failed.error).toContain('serialize outgoing page failed');
    expect(failed.notebook.activePageIndex).toBe(0);
  });

  it('aborts (no switch) when persistence fails', async () => {
    const seams = makeSeams({
      writePageInk: vi.fn(async () => {
        throw new Error('lock conflict');
      }),
    });
    const failed = await switchNotebookPage({
      docId: 'doc-1',
      notebook: makeNotebook(),
      targetIndex: 1,
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      ...seams,
    });
    expect(failed.switched).toBe(false);
    expect(failed.error).toContain('persist outgoing page failed');
  });
});

describe('switchNotebookPage — restore from stored snapshot', () => {
  it('reopens the incoming page ink and adopts its layers/dimensions', async () => {
    const savedBytes = new Uint8Array([9, 8, 7]);
    const seams = makeSeams({
      readPageInk: vi.fn(async () => savedBytes),
      openInkBytes: vi.fn(async () =>
        makeSnapshot(
          [
            {
              id: 'layer-1-doc-1',
              name: 'Layer 1',
              type: 'raster',
              visible: true,
              opacity: 1,
              blendMode: 'normal',
              locked: false,
              parentId: null,
            },
            {
              id: 'pdf-linked-x',
              name: 'PDF Page 2',
              type: 'pdf-linked',
              visible: true,
              opacity: 1,
              blendMode: 'normal',
              locked: true,
              parentId: null,
              pdfLinked: { sourceId: 'src-1', pageIndex: 1, renderBg: 'opaque' },
            },
          ],
          { width: 1263, height: 893 }
        )
      ),
    });

    const result = await switchNotebookPage({
      docId: 'doc-1',
      notebook: makeNotebook(),
      targetIndex: 1,
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      ...seams,
    });

    expect(result.switched).toBe(true);
    expect(result.restoredFromInk).toBe(true);
    expect(seams.openInkBytes).toHaveBeenCalledWith('doc-1', 'doc-1.ink', savedBytes);
    // Snapshot layers adopted as-is (PdfLinked meta already correct — no rebind).
    expect(result.layers.map((l) => l.id)).toEqual(['layer-1-doc-1', 'pdf-linked-x']);
    expect(result.dimensions).toEqual({ width: 1263, height: 893, dpi: 108 });
    expect(result.activeLayerId).toBe('layer-1-doc-1');
    // Restored path never recreates the document nor re-adds the background.
    expect(seams.closeDocument).not.toHaveBeenCalled();
    expect(seams.createDocument).not.toHaveBeenCalled();
    expect(seams.addLayer).not.toHaveBeenCalled();
  });

  it('falls back to blank recreation when the snapshot cannot be opened', async () => {
    const seams = makeSeams({
      readPageInk: vi.fn(async () => new Uint8Array([1])),
      openInkBytes: vi.fn(async () => {
        throw new Error('corrupt ink');
      }),
      createDocument: vi.fn(async () => blankSnapshot),
    });

    const result = await switchNotebookPage({
      docId: 'doc-1',
      notebook: makeNotebook(),
      targetIndex: 1,
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      ...seams,
    });
    expect(result.switched).toBe(true);
    expect(result.restoredFromInk).toBe(false);
    expect(seams.closeDocument).toHaveBeenCalledWith('doc-1');
    expect(seams.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        docId: 'doc-1',
        dimensions: { width: 1263, height: 893, dpi: undefined },
      })
    );
  });
});

describe('switchNotebookPage — first visit (fresh blank page)', () => {
  it('recreates a blank engine doc at the incoming page dimensions + binds the PDF background', async () => {
    const seams = makeSeams({ createDocument: vi.fn(async () => blankSnapshot) });

    const result = await switchNotebookPage({
      docId: 'doc-1',
      notebook: makeNotebook(),
      targetIndex: 1,
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      backgroundHex: '#f5f0e8',
      ...seams,
    });

    expect(result.switched).toBe(true);
    expect(result.restoredFromInk).toBe(false);
    expect(result.dimensions).toEqual({ width: 1263, height: 893, dpi: undefined });
    // Blank page layers (resetToNewCanvas convention) + PdfLinked background.
    expect(result.layers.map((l) => l.id)).toEqual([
      'layer-1-doc-1',
      expect.any(String), // pdf-linked layer (generated id)
      'layer-bg-doc-1',
    ]);
    const pdfLayer = result.layers[1];
    expect(pdfLayer.type).toBe('pdf-linked');
    expect(pdfLayer.pdfLinked?.pageIndex).toBe(1);
    expect(pdfLayer.pdfLinked?.sourceId).toBe('src-1');
    // Engine binding: added at the seed convention index (above Background).
    expect(seams.addLayer).toHaveBeenCalledWith('doc-1', pdfLayer, 1, false);
    expect(seams.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ backgroundHex: '#f5f0e8' })
    );
  });

  it('binds no PDF background for pages beyond the source page count', async () => {
    const seams = makeSeams({
      createDocument: vi.fn(async () => ({
        ...blankSnapshot,
        dimensions: { width: 800, height: 600, dpi: 108 },
      })),
    });
    const notebook = makeNotebook({
      pages: [
        ...makeNotebook().pages,
        { id: 'page-c', dimensions: { width: 800, height: 600 }, ink: 'layers/page-c.json' },
      ],
    });

    const result = await switchNotebookPage({
      docId: 'doc-1',
      notebook,
      targetIndex: 2, // >= pageCount (2) → blank page, no PDF binding
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      ...seams,
    });
    expect(result.switched).toBe(true);
    expect(result.layers.map((l) => l.id)).toEqual(['layer-1-doc-1', 'layer-bg-doc-1']);
    expect(seams.addLayer).not.toHaveBeenCalled();
  });

  it('fails cleanly when engine document creation returns null', async () => {
    const seams = makeSeams(); // createDocument default: null
    const result = await switchNotebookPage({
      docId: 'doc-1',
      notebook: makeNotebook(),
      targetIndex: 1,
      pdfPageCount: 2,
      pdfSourceId: 'src-1',
      ...seams,
    });
    expect(result.switched).toBe(false);
    expect(result.error).toContain('engine document creation failed');
  });
});