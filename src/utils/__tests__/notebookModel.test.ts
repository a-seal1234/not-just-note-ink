/**
 * TASK-214 Slice 3 — notebook model tests: the pure frontend `.noteink`
 * contract logic (pages/sources meta, PdfLinked layer creation, one-way
 * `.ink` → `.noteink` upgrade rule) from DESIGN.md Rev. 2 §1.2 / §2 / §3.
 */

import { describe, expect, it, beforeEach } from 'vitest';
import {
  appendNotebookPage,
  buildNotebookExportLayersByPage,
  buildNotebookMetaFromOptions,
  containerFormatExtension,
  createNoteinkPageMeta,
  createNoteinkSourceMeta,
  createPdfLinkedLayer,
  noteinkPageInkPath,
  noteinkSourcePdfPath,
  resolveContainerFormat,
  sanitizeNoteinkPageTemplate,
  sanitizePdfLinkedMeta,
  selectNotebookPage,
  shouldPromptNoteinkUpgrade,
  __resetNoteinkPageIdCounter,
} from '../notebookModel';
import {
  getPdfLinkedMeta,
  hasPdfLinkedLayers,
  isDirectlyDrawableLayer,
  isPdfLinkedLayer,
  type LayerItem,
} from '../../types/editor';

beforeEach(() => {
  __resetNoteinkPageIdCounter();
});

describe('notebook page/source meta (DESIGN.md §3)', () => {
  it('builds per-page ink paths and source paths per the flat ZIP layout', () => {
    expect(noteinkPageInkPath('p1')).toBe('layers/p1.json');
    expect(noteinkSourcePdfPath('src-abc')).toBe('sources/pdf/src-abc.pdf');
  });

  it('creates page meta with dimensions, ink path and optional template', () => {
    const page = createNoteinkPageMeta({ width: 1654, height: 2339, dpi: 200 }, {
      template: 'ruled',
    });
    expect(page.id).toBe('p1');
    expect(page.dimensions).toEqual({ width: 1654, height: 2339, dpi: 200 });
    expect(page.ink).toBe('layers/p1.json');
    expect(page.template).toBe('ruled');

    const blank = createNoteinkPageMeta({ width: 100, height: 100 });
    expect(blank.template).toBeUndefined(); // 'blank' is the implicit default
  });

  it('keeps page ids unique within a notebook', () => {
    const first = createNoteinkPageMeta({ width: 10, height: 10 });
    const second = createNoteinkPageMeta(
      { width: 10, height: 10 },
      { existing: [first] }
    );
    expect(first.id).not.toBe(second.id);
  });

  it('sanitizes page templates to the four documented presets', () => {
    expect(sanitizeNoteinkPageTemplate('grid')).toBe('grid');
    expect(sanitizeNoteinkPageTemplate('dot')).toBe('dot');
    expect(sanitizeNoteinkPageTemplate('ruled')).toBe('ruled');
    expect(sanitizeNoteinkPageTemplate('blank')).toBe('blank');
    expect(sanitizeNoteinkPageTemplate('nope')).toBe('blank');
    expect(sanitizeNoteinkPageTemplate(undefined)).toBe('blank');
  });

  it('creates source meta with the bundled PDF path and defaults', () => {
    const source = createNoteinkSourceMeta({
      id: 'src-abc',
      title: 'Lecture 3',
      pageCount: 12,
      sha256: 'ABC123',
    });
    expect(source).toEqual({
      id: 'src-abc',
      kind: 'pdf',
      path: 'sources/pdf/src-abc.pdf',
      embed_mode: 'full',
      title: 'Lecture 3',
      pageCount: 12,
      sha256: 'abc123',
    });
  });
});

describe('buildNotebookMetaFromOptions (New Canvas notebook mode)', () => {
  const baseOptions = {
    name: 'My Notebook',
    width: 1654,
    height: 2339,
    dpi: 200,
  };

  it('builds a single blank page without a PDF selection', () => {
    const { meta, pdfLinkedLayerSeed } = buildNotebookMetaFromOptions({
      ...baseOptions,
      pageTemplate: 'grid',
    });
    expect(meta.format).toBe('noteink-v1');
    expect(meta.schema_version).toBe(1);
    expect(meta.name).toBe('My Notebook');
    expect(meta.pages).toHaveLength(1);
    expect(meta.pages[0].template).toBe('grid');
    expect(meta.sources).toHaveLength(0);
    expect(meta.activePageIndex).toBe(0);
    expect(pdfLinkedLayerSeed).toBeNull();
  });

  it('records the PDF source and a full-page opaque PdfLinked seed', () => {
    const { meta, pdfLinkedLayerSeed } = buildNotebookMetaFromOptions({
      ...baseOptions,
      pdfSource: { name: 'Lecture 3.pdf', sizeBytes: 1234 },
    });
    expect(meta.sources).toHaveLength(1);
    expect(meta.sources[0].kind).toBe('pdf');
    expect(meta.sources[0].title).toBe('Lecture 3.pdf');
    expect(pdfLinkedLayerSeed).toEqual({
      sourceId: meta.sources[0].id,
      pageIndex: 0,
      cropRect: null,
      transform: null,
      opacity: 1,
      blendMode: 'normal',
      renderBg: 'opaque',
    });
  });

  it('auto-seeds ALL pages with per-page dimensions at the 1.5 seed scale', () => {
    const { meta } = buildNotebookMetaFromOptions(
      {
        ...baseOptions,
        pdfSource: { name: 'mixed.pdf', sizeBytes: 10 },
      },
      {
        pageCount: 2,
        pageDimensions: [
          { width: 595.28, height: 841.89 }, // A4 portrait (points)
          { width: 841.89, height: 595.28 }, // A4 landscape (points)
        ],
      }
    );
    expect(meta.pages).toHaveLength(2);
    // 1.5× points → pixels (rounded), effective 108 dpi; A4 → 893×1263.
    expect(meta.pages[0].dimensions).toEqual({ width: 893, height: 1263, dpi: 108 });
    expect(meta.pages[1].dimensions).toEqual({ width: 1263, height: 893, dpi: 108 });
    expect(meta.pages.map((p) => p.id)).toEqual(['p1', 'p2']);
  });

  it('falls back to user dimensions for pages beyond the dims array or null dims', () => {
    const { meta: partial } = buildNotebookMetaFromOptions(
      { ...baseOptions, pdfSource: { name: 'p.pdf', sizeBytes: 10 } },
      { pageCount: 3, pageDimensions: [{ width: 100, height: 200 }] }
    );
    expect(partial.pages).toHaveLength(3);
    expect(partial.pages[0].dimensions).toEqual({ width: 150, height: 300, dpi: 108 });
    expect(partial.pages[1].dimensions).toEqual({ width: 1654, height: 2339, dpi: 200 });
    expect(partial.pages[2].dimensions).toEqual({ width: 1654, height: 2339, dpi: 200 });

    const { meta: nullDims } = buildNotebookMetaFromOptions(
      { ...baseOptions, pdfSource: { name: 'p.pdf', sizeBytes: 10 } },
      { pageCount: 2, pageDimensions: null }
    );
    expect(nullDims.pages).toHaveLength(2);
    expect(nullDims.pages[0].dimensions).toEqual({ width: 1654, height: 2339, dpi: 200 });
  });

  it('defaults to a single page when pageCount is absent', () => {
    const { meta } = buildNotebookMetaFromOptions({
      ...baseOptions,
      pdfSource: { name: 'p.pdf', sizeBytes: 10 },
    });
    expect(meta.pages).toHaveLength(1);
  });

  it('appends page 2 and clamps page selection', () => {
    const { meta } = buildNotebookMetaFromOptions(baseOptions);
    const { meta: meta2, page } = appendNotebookPage(meta, {
      width: 1654,
      height: 2339,
      dpi: 200,
    });
    expect(meta2.pages).toHaveLength(2);
    expect(page.id).toBe('p2');
    expect(selectNotebookPage(meta2, 1).activePageIndex).toBe(1);
    expect(selectNotebookPage(meta2, 5).activePageIndex).toBe(0); // clamped
    expect(selectNotebookPage(meta2, -1).activePageIndex).toBe(0);
  });
});

describe('PdfLinked layer creation (DESIGN.md §2)', () => {
  it('creates a locked full-page background layer for opaque uncropped metas', () => {
    const layer = createPdfLinkedLayer({
      sourceId: 'src-abc',
      pageIndex: 0,
      cropRect: null,
      renderBg: 'opaque',
    });
    expect(layer.type).toBe('pdf-linked');
    expect(layer.locked).toBe(true); // §2.3: locked, bottom-most background
    expect(isPdfLinkedLayer(layer)).toBe(true);
    expect(getPdfLinkedMeta(layer)?.sourceId).toBe('src-abc');
  });

  it('creates an unlocked snippet layer for cropped/transparent metas', () => {
    const layer = createPdfLinkedLayer({
      sourceId: 'src-abc',
      pageIndex: 3,
      cropRect: [10, 20, 100, 50],
      renderBg: 'transparent',
    });
    expect(layer.locked).toBe(false);
    expect(getPdfLinkedMeta(layer)?.cropRect).toEqual([10, 20, 100, 50]);
  });

  it('rejects metas without a sourceId', () => {
    expect(() =>
      createPdfLinkedLayer({ sourceId: '', pageIndex: 0 })
    ).toThrow(/sourceId/);
  });

  it('sanitizes crop/opacity/renderBg per the contract', () => {
    expect(sanitizePdfLinkedMeta(null)).toBeNull();
    expect(sanitizePdfLinkedMeta({ pageIndex: 0 })).toBeNull(); // no sourceId
    const meta = sanitizePdfLinkedMeta({
      sourceId: ' src-1 ',
      pageIndex: 2.7,
      cropRect: [1, 2, 0, 5], // degenerate → full page
      opacity: 4,
      renderBg: 'transparent',
    });
    expect(meta).toEqual({
      sourceId: 'src-1',
      pageIndex: 2,
      cropRect: null,
      transform: null,
      opacity: 1,
      blendMode: 'normal',
      renderBg: 'transparent',
    });
  });
});

describe('LayerCapability mismatch guard mirror', () => {
  const raster: LayerItem = {
    id: 'l1',
    name: 'Layer 1',
    type: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    parentId: null,
  };
  const pdfLayer = createPdfLinkedLayer({ sourceId: 's', pageIndex: 0 });

  it('only raster layers are directly drawable', () => {
    expect(isDirectlyDrawableLayer(raster)).toBe(true);
    expect(isDirectlyDrawableLayer(pdfLayer)).toBe(false);
    expect(isDirectlyDrawableLayer({ ...raster, locked: true })).toBe(false);
  });

  it('detects pdf-linked layers in a stack', () => {
    expect(hasPdfLinkedLayers([raster])).toBe(false);
    expect(hasPdfLinkedLayers([raster, pdfLayer])).toBe(true);
    expect(hasPdfLinkedLayers(null)).toBe(false);
  });
});

describe('one-way .ink → .noteink upgrade rule (DESIGN.md §1.2)', () => {
  const rasterOnly: LayerItem[] = [
    {
      id: 'l1',
      name: 'Layer 1',
      type: 'raster',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      parentId: null,
    },
  ];
  const pdfLayer = createPdfLinkedLayer({ sourceId: 's', pageIndex: 0 });

  it('does not prompt for a plain single-page .ink document', () => {
    expect(
      shouldPromptNoteinkUpgrade({
        containerFormat: 'ink-v2',
        pageCount: 1,
        layers: rasterOnly,
      })
    ).toBe(false);
  });

  it('prompts when a .ink document gains page 2', () => {
    expect(
      shouldPromptNoteinkUpgrade({
        containerFormat: 'ink-v2',
        pageCount: 2,
        layers: rasterOnly,
      })
    ).toBe(true);
  });

  it('prompts when a .ink document gains a PdfLinked layer', () => {
    expect(
      shouldPromptNoteinkUpgrade({
        containerFormat: 'ink-v2',
        pageCount: 1,
        layers: [...rasterOnly, pdfLayer],
      })
    ).toBe(true);
  });

  it('never prompts for noteink-v1 documents, dismissed or upgraded docs', () => {
    expect(
      shouldPromptNoteinkUpgrade({
        containerFormat: 'noteink-v1',
        pageCount: 3,
        layers: [...rasterOnly, pdfLayer],
      })
    ).toBe(false);
    expect(
      shouldPromptNoteinkUpgrade({
        containerFormat: 'ink-v2',
        pageCount: 2,
        layers: rasterOnly,
        upgradePromptDismissed: true,
      })
    ).toBe(false);
    expect(
      shouldPromptNoteinkUpgrade({
        containerFormat: 'ink-v2',
        pageCount: 2,
        layers: rasterOnly,
        upgraded: true,
      })
    ).toBe(false);
  });

  it('resolves the save container format and extension', () => {
    expect(resolveContainerFormat({ notebook: null, pageCount: 1, layers: rasterOnly })).toBe('ink-v2');
    expect(
      resolveContainerFormat({ notebook: null, pageCount: 1, layers: rasterOnly, upgradeAccepted: true })
    ).toBe('noteink-v1');
    expect(containerFormatExtension('ink-v2')).toBe('.ink');
    expect(containerFormatExtension('noteink-v1')).toBe('.noteink');
  });
});

describe('buildNotebookExportLayersByPage (TASK-214 task 3)', () => {
  const exportNotebook = {
    format: 'noteink-v1' as const,
    schema_version: 1 as const,
    name: 'Export Test',
    pages: [
      createNoteinkPageMeta({ width: 893, height: 1263 }, {}),
      createNoteinkPageMeta({ width: 1263, height: 893 }, {}),
      createNoteinkPageMeta({ width: 800, height: 600 }, {}),
    ],
    sources: [
      { id: 'src-1', kind: 'pdf' as const, path: 'sources/pdf/src-1.pdf', pageCount: 2 },
    ],
    activePageIndex: 0,
  };

  it('gives every PDF-seeded page its own PdfLinked background reference', () => {
    const byPage = buildNotebookExportLayersByPage(exportNotebook, []);
    expect(byPage).toHaveLength(3);
    expect(byPage[0][0].type).toBe('pdf-linked');
    expect(byPage[0][0].pdfLinked?.pageIndex).toBe(0);
    expect(byPage[0][0].pdfLinked?.sourceId).toBe('src-1');
    expect(byPage[1][0].pdfLinked?.pageIndex).toBe(1);
    // Page 2 is beyond the source's page count → user-added blank page.
    expect(byPage[2]).toEqual([]);
  });

  it('reuses the live layer when it already references the target page', () => {
    const live = createPdfLinkedLayer({
      sourceId: 'src-1',
      pageIndex: 1,
      renderBg: 'opaque',
      opacity: 0.8,
    });
    const byPage = buildNotebookExportLayersByPage(exportNotebook, [live]);
    // Identity reuse keeps user opacity/blend tweaks in the export.
    expect(byPage[1][0]).toBe(live);
    expect(byPage[0][0]).not.toBe(live);
    expect(byPage[0][0].pdfLinked?.pageIndex).toBe(0);
  });

  it('returns empty layer sets when there is no PDF source', () => {
    const noPdf = { ...exportNotebook, sources: [] };
    expect(buildNotebookExportLayersByPage(noPdf, [])).toEqual([[], [], []]);
  });
});