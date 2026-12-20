/**
 * TASK-214 Slice 3 — frontend notebook model (pure, engine-independent).
 *
 * Multi-page notebooks are a frontend/storage concern (DESIGN.md Rev. 2 §1.1):
 * the ink-engine always operates on ONE page at a time, so this module owns
 * the `.noteink` (noteink-v1) document meta that travels with a document tab:
 * pages[], sources[], the active page index, and the one-way `.ink` →
 * `.noteink` upgrade rule (§1.2).
 *
 * Everything here is pure and unit-testable; persistence (OPFS
 * `sources/pdf/<sourceId>.pdf`, chunked ingest, byte-range streaming) belongs
 * to the storage slices (TASK-214 Slice 2 / Agent 2) and is consumed through
 * the typed interfaces in `src/types/editor.ts`.
 */

import type {
  LayerItem,
  NewCanvasOptions,
  NoteinkPageMeta,
  NoteinkPageTemplate,
  NoteinkSourceMeta,
  NotebookDocumentMeta,
  PdfLinkedMeta,
  PdfLinkedRenderBg,
} from '../types/editor';
import { hasPdfLinkedLayers } from '../types/editor';

/** Notebook page templates offered by the New Canvas dialog (DESIGN.md §6). */
export const NOTEBOOK_PAGE_TEMPLATES: ReadonlyArray<{
  id: NoteinkPageTemplate;
  label: string;
}> = [
  { id: 'blank', label: 'Blank' },
  { id: 'grid', label: 'Grid' },
  { id: 'ruled', label: 'Ruled' },
  { id: 'dot', label: 'Dot' },
] as const;

export interface NotebookPreset {
  id: string;
  name: string;
  /** Pixel width at `defaultDpi`. */
  width: number;
  /** Pixel height at `defaultDpi`. */
  height: number;
  /** Human-readable physical/aspect size label (e.g. '210 × 297 mm'). */
  sizeLabel: string;
  ratioLabel: string;
  defaultDpi: number;
  defaultUnit: 'mm' | 'in' | 'px';
  tag: string;
  description?: string;
}

/**
 * Dedicated Notebook presets (physical paper formats at 300 DPI by default,
 * plus 16:9 notes/slides). Kept separate from `CANVAS_PRESETS`
 * (Illustration / Manga / Webtoon).
 */
export const NOTEBOOK_PRESETS: ReadonlyArray<NotebookPreset> = [
  {
    id: 'nb-a4-portrait-300',
    name: 'A4 Portrait',
    width: 2480,
    height: 3508,
    sizeLabel: '210 × 297 mm',
    ratioLabel: 'A4',
    defaultDpi: 300,
    defaultUnit: 'mm',
    tag: 'A4',
    description: 'Standard ISO A4 portrait sheet (210 × 297 mm, 300 DPI)',
  },
  {
    id: 'nb-b5-portrait-300',
    name: 'B5 Portrait',
    width: 2079,
    height: 2953,
    sizeLabel: '176 × 250 mm',
    ratioLabel: 'B5',
    defaultDpi: 300,
    defaultUnit: 'mm',
    tag: 'B5',
    description: 'Classic B5 notebook format (176 × 250 mm, 300 DPI)',
  },
  {
    id: 'nb-letter-portrait-300',
    name: 'Letter Portrait',
    width: 2550,
    height: 3300,
    sizeLabel: '8.5 × 11 in',
    ratioLabel: 'Letter',
    defaultDpi: 300,
    defaultUnit: 'in',
    tag: 'Letter',
    description: 'US Letter portrait sheet (8.5 × 11 in, 300 DPI)',
  },
  {
    id: 'nb-a5-portrait-300',
    name: 'A5 Portrait',
    width: 1748,
    height: 2480,
    sizeLabel: '148 × 210 mm',
    ratioLabel: 'A5',
    defaultDpi: 300,
    defaultUnit: 'mm',
    tag: 'A5',
    description: 'Compact ISO A5 notebook format (148 × 210 mm, 300 DPI)',
  },
  {
    id: 'nb-slides-16-9',
    name: '16:9 Note / Slides',
    width: 1920,
    height: 1080,
    sizeLabel: '1920 × 1080 px',
    ratioLabel: '16:9',
    defaultDpi: 150,
    defaultUnit: 'px',
    tag: '16:9',
    description: 'Widescreen landscape page for slides and presentation notes',
  },
] as const;

export const DEFAULT_NOTEBOOK_PRESET: NotebookPreset = NOTEBOOK_PRESETS[0];

export const NOTEINK_FORMAT = 'noteink-v1' as const;
export const INK_V2_FORMAT = 'ink-v2' as const;
export const NOTEINK_SCHEMA_VERSION = 1;

/**
 * TASK-214 follow-up — scale from PDF points to notebook page pixels.
 * Matches the pdfWorker's default render scale (zoomTier 1 → 1.5×), so a
 * freshly seeded page's canvas is exactly the size of its tier-1 render:
 * the engine PDF upload is 1:1 with no resampling (A4 595.28×841.89 pt →
 * 893×1263 px, effective 108 dpi).
 */
export const PDF_PAGE_SEED_SCALE = 1.5;
/** Effective DPI of {@link PDF_PAGE_SEED_SCALE} (72 pt/inch × 1.5). */
export const PDF_PAGE_SEED_DPI = 108;

const VALID_TEMPLATES: ReadonlySet<string> = new Set<NoteinkPageTemplate>([
  'blank',
  'grid',
  'ruled',
  'dot',
]);

export function sanitizeNoteinkPageTemplate(raw: unknown): NoteinkPageTemplate {
  return typeof raw === 'string' && VALID_TEMPLATES.has(raw)
    ? (raw as NoteinkPageTemplate)
    : 'blank';
}

/** Per-page vector strokes path inside the flat `.noteink` ZIP (DESIGN.md §3.2). */
export function noteinkPageInkPath(pageId: string): string {
  return `layers/${pageId}.json`;
}

/** Bundled PDF source path inside the flat `.noteink` ZIP (DESIGN.md §3.2). */
export function noteinkSourcePdfPath(sourceId: string): string {
  return `sources/pdf/${sourceId}.pdf`;
}

let pageIdCounter = 0;

/** Deterministic-per-session page id (`p1`, `p2`, …) matching the design doc examples. */
export function createNoteinkPageId(existing: ReadonlyArray<{ id: string }> = []): string {
  const used = new Set(existing.map((p) => p.id));
  let candidate = `p${++pageIdCounter}`;
  while (used.has(candidate)) {
    candidate = `p${++pageIdCounter}`;
  }
  return candidate;
}

/** Test seam: reset the page-id counter (used by unit tests). */
export function __resetNoteinkPageIdCounter(): void {
  pageIdCounter = 0;
}

export function createNoteinkPageMeta(
  dimensions: { width: number; height: number; dpi?: number },
  options: { id?: string; template?: NoteinkPageTemplate; existing?: ReadonlyArray<NoteinkPageMeta> } = {}
): NoteinkPageMeta {
  const id = options.id ?? createNoteinkPageId(options.existing ?? []);
  const meta: NoteinkPageMeta = {
    id,
    dimensions: {
      width: Math.max(1, Math.round(dimensions.width)),
      height: Math.max(1, Math.round(dimensions.height)),
      ...(typeof dimensions.dpi === 'number' && Number.isFinite(dimensions.dpi)
        ? { dpi: Math.max(1, Math.round(dimensions.dpi)) }
        : {}),
    },
    ink: noteinkPageInkPath(id),
  };
  const template = sanitizeNoteinkPageTemplate(options.template);
  if (template !== 'blank') {
    meta.template = template;
  }
  return meta;
}

export function createNoteinkSourceMeta(options: {
  id?: string;
  title?: string;
  pageCount?: number;
  sha256?: string;
}): NoteinkSourceMeta {
  const id =
    options.id ??
    `src-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const meta: NoteinkSourceMeta = {
    id,
    kind: 'pdf',
    path: noteinkSourcePdfPath(id),
    embed_mode: 'full',
  };
  if (typeof options.title === 'string' && options.title.trim()) {
    meta.title = options.title.trim();
  }
  if (typeof options.pageCount === 'number' && Number.isFinite(options.pageCount)) {
    meta.pageCount = Math.max(0, Math.floor(options.pageCount));
  }
  if (typeof options.sha256 === 'string' && options.sha256.trim()) {
    meta.sha256 = options.sha256.trim().toLowerCase();
  }
  return meta;
}

/**
 * Builds the initial notebook meta for a notebook-mode New Canvas creation.
 * With a PDF selection the first page becomes a `PdfLinked` background page
 * (DESIGN.md §2.3: locked, bottom-most, cropRect null, renderBg opaque);
 * the source meta is recorded so the Slice-2 ingest can fill in
 * sha256/pageCount once the chunked write completes.
 *
 * TASK-214 follow-up — per-page dimensions: when `extras.pageDimensions`
 * (per-page MediaBox sizes in points from ingest) is present, ALL pages
 * (`1..pageCount`) are auto-seed with their own dimensions at
 * {@link PDF_PAGE_SEED_SCALE} instead of one page at the user-chosen canvas
 * size. Pages beyond the array (or a null array) fall back to the
 * user-chosen dimensions, so the page count is always honoured.
 */
export function buildNotebookMetaFromOptions(
  options: Pick<NewCanvasOptions, 'name' | 'width' | 'height' | 'dpi' | 'pageTemplate' | 'pdfSource'>,
  extras: {
    pageCount?: number;
    sha256?: string;
    sourceId?: string;
    pageDimensions?: ReadonlyArray<{ width: number; height: number }> | null;
  } = {}
): { meta: NotebookDocumentMeta; pdfLinkedLayerSeed: PdfLinkedMeta | null } {
  const name =
    typeof options.name === 'string' && options.name.trim()
      ? options.name.trim().replace(/\*+$/, '').trim() || 'Untitled'
      : 'Untitled';
  const userDimensions = {
    width: options.width,
    height: options.height,
    dpi: options.dpi,
  };
  const template = sanitizeNoteinkPageTemplate(options.pageTemplate);

  let sources: NoteinkSourceMeta[] = [];
  let pdfLinkedLayerSeed: PdfLinkedMeta | null = null;

  if (options.pdfSource) {
    const source = createNoteinkSourceMeta({
      // TASK-214 wiring: when a real chunked ingest ran, its generated
      // sourceId is authoritative — the PdfLinked seed must reference it so
      // the layer resolves against the stored `sources/pdf/<sourceId>.pdf`.
      id: extras.sourceId,
      title: options.pdfSource.name,
      pageCount: extras.pageCount,
      sha256: extras.sha256,
    });
    sources = [source];
    pdfLinkedLayerSeed = {
      sourceId: source.id,
      pageIndex: 0,
      cropRect: null,
      transform: null,
      opacity: 1,
      blendMode: 'normal',
      renderBg: 'opaque',
    };
  }

  // TASK-214 follow-up — auto-seed ALL pages with per-page dimensions.
  let pages: NoteinkPageMeta[];
  if (options.pdfSource) {
    const pageCount = Math.max(1, Math.floor(extras.pageCount ?? 1));
    pages = [];
    for (let i = 0; i < pageCount; i++) {
      const pt = extras.pageDimensions?.[i];
      const dims =
        pt &&
        Number.isFinite(pt.width) &&
        Number.isFinite(pt.height) &&
        pt.width > 0 &&
        pt.height > 0
          ? {
              width: pt.width * PDF_PAGE_SEED_SCALE,
              height: pt.height * PDF_PAGE_SEED_SCALE,
              dpi: PDF_PAGE_SEED_DPI,
            }
          : userDimensions;
      pages.push(createNoteinkPageMeta(dims, { template }));
    }
  } else {
    pages = [createNoteinkPageMeta(userDimensions, { template })];
  }
  const meta: NotebookDocumentMeta = {
    format: NOTEINK_FORMAT,
    schema_version: NOTEINK_SCHEMA_VERSION,
    name,
    pages,
    sources,
    activePageIndex: 0,
  };
  return { meta, pdfLinkedLayerSeed };
}

/**
 * Appends a page to the notebook (the "add page 2" action). Returns the new
 * meta plus the appended page; the caller decides whether to surface the
 * one-way upgrade prompt (see `shouldPromptNoteinkUpgrade`).
 */
export function appendNotebookPage(
  meta: NotebookDocumentMeta,
  dimensions: { width: number; height: number; dpi?: number },
  options: { template?: NoteinkPageTemplate } = {}
): { meta: NotebookDocumentMeta; page: NoteinkPageMeta } {
  const template = sanitizeNoteinkPageTemplate(options.template);
  const page = createNoteinkPageMeta(dimensions, {
    template,
    existing: meta.pages,
  });
  return {
    meta: {
      ...meta,
      pages: [...meta.pages, page],
    },
    page,
  };
}

export function selectNotebookPage(
  meta: NotebookDocumentMeta,
  pageIndex: number
): NotebookDocumentMeta {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= meta.pages.length) {
    return meta;
  }
  if (meta.activePageIndex === pageIndex) return meta;
  return { ...meta, activePageIndex: pageIndex };
}

// ---- PdfLinked layer helpers ----

function clampUnit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : fallback;
}

function sanitizeCropRect(
  raw: unknown
): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN));
  if (nums.some((v) => Number.isNaN(v))) return null;
  const [x, y, w, h] = nums as [number, number, number, number];
  // Degenerate crops are treated as "full page" (null) by the renderer.
  if (w <= 0 || h <= 0) return null;
  return [x, y, w, h];
}

function sanitizeTransform(
  raw: unknown
): [number, number, number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 6) return null;
  const nums = raw.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN));
  if (nums.some((v) => Number.isNaN(v))) return null;
  return nums as [number, number, number, number, number, number];
}

/** Validates/normalizes a PdfLinked meta for storage on a layer. */
export function sanitizePdfLinkedMeta(raw: Partial<PdfLinkedMeta> | null | undefined): PdfLinkedMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const sourceId = typeof raw.sourceId === 'string' ? raw.sourceId.trim() : '';
  if (!sourceId) return null;
  const pageIndex =
    typeof raw.pageIndex === 'number' && Number.isFinite(raw.pageIndex)
      ? Math.max(0, Math.floor(raw.pageIndex))
      : 0;
  const renderBg: PdfLinkedRenderBg | null =
    raw.renderBg === 'transparent' ? 'transparent' : 'opaque';
  return {
    sourceId: sourceId,
    pageIndex: pageIndex,
    cropRect: sanitizeCropRect(raw.cropRect),
    transform: sanitizeTransform(raw.transform),
    opacity: clampUnit(raw.opacity, 1),
    blendMode: raw.blendMode ?? 'normal',
    renderBg: renderBg,
  };
}

let pdfLayerCounter = 0;

/**
 * Creates a `pdf-linked` LayerItem referencing a registered source. The
 * layer is metadata-only: locked by default for full-page backgrounds
 * (DESIGN.md §2.3) and never directly drawable (LayerCapability guard).
 */
export function createPdfLinkedLayer(
  meta: PdfLinkedMeta,
  options: { name?: string; id?: string; locked?: boolean } = {}
): LayerItem {
  const sanitized = sanitizePdfLinkedMeta(meta);
  if (!sanitized) {
    throw new Error('createPdfLinkedLayer: sourceId is required');
  }
  const id =
    options.id ??
    `pdf-linked-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${++pdfLayerCounter}`;
  const name =
    options.name?.trim() ||
    tLayerName(sanitized.pageIndex);
  const isBackground = sanitized.renderBg === 'opaque' && sanitized.cropRect == null;
  return {
    id,
    name,
    type: 'pdf-linked',
    visible: true,
    opacity: sanitized.opacity ?? 1,
    blendMode: sanitized.blendMode ?? 'normal',
    locked: options.locked ?? isBackground,
    parentId: null,
    thumbnailUrl: '',
    pdfLinked: sanitized,
  };
}

function tLayerName(pageIndex: number): string {
  // Plain English default keeps this module pure (no i18n runtime in
  // unit tests); the layers panel renames layers through its own flow.
  return `PDF Page ${pageIndex + 1}`;
}

/**
 * Builds the notebook meta used when a user ACCEPTS the one-way `.ink` →
 * `.noteink` upgrade (DESIGN.md §1.2): page 1 is the current canvas, the
 * document is flagged `upgradedFromInk` so the save target flips to
 * `.noteink` while the original `.ink` file is never modified in place.
 */
export function createNotebookFromInkDocument(input: {
  name: string;
  dimensions: { width: number; height: number; dpi?: number };
  template?: NoteinkPageTemplate;
}): NotebookDocumentMeta {
  const name =
    typeof input.name === 'string' && input.name.trim()
      ? input.name.trim().replace(/\*+$/, '').trim() || 'Untitled'
      : 'Untitled';
  const page = createNoteinkPageMeta(input.dimensions, { template: input.template });
  return {
    format: NOTEINK_FORMAT,
    schema_version: NOTEINK_SCHEMA_VERSION,
    name,
    pages: [page],
    sources: [],
    activePageIndex: 0,
    upgradedFromInk: true,
  };
}

/**
 * One-way upgrade rule (DESIGN.md §1.2): a `.ink` (ink-v2) document stays
 * `.ink` until the user adds page 2 or a `PdfLinked` layer. At that point the
 * save target switches to `.noteink` — but only after an explicit prompt;
 * existing `.ink` files are never silently upgraded.
 *
 * Returns true when the document currently carries a notebook-only feature
 * while still being an ink-v2 document (i.e. the prompt should be shown).
 */
export function shouldPromptNoteinkUpgrade(input: {
  containerFormat: 'ink-v2' | 'noteink-v1' | null | undefined;
  pageCount: number;
  layers: ReadonlyArray<Pick<LayerItem, 'type'>> | null | undefined;
  /** Already prompted/accepted for this document — never nag twice. */
  upgradePromptDismissed?: boolean;
  upgraded?: boolean;
}): boolean {
  if (input.upgraded) return false;
  if (input.upgradePromptDismissed) return false;
  if (input.containerFormat === 'noteink-v1') return false;
  const hasNotebookFeature = input.pageCount >= 2 || hasPdfLinkedLayers(input.layers);
  return hasNotebookFeature;
}

/**
 * Resolves the container format a document should save as. Notebook docs and
 * docs that gained a notebook-only feature (after the explicit prompt) save
 * as `.noteink`; plain single-canvas docs stay `.ink`.
 */
export function resolveContainerFormat(input: {
  notebook: NotebookDocumentMeta | null | undefined;
  pageCount: number;
  layers: ReadonlyArray<Pick<LayerItem, 'type'>> | null | undefined;
  upgradeAccepted?: boolean;
}): 'ink-v2' | 'noteink-v1' {
  if (input.notebook) return 'noteink-v1';
  if (input.upgradeAccepted) return 'noteink-v1';
  return 'ink-v2';
}

/** Suggested save-file extension for the resolved container format. */
export function containerFormatExtension(format: 'ink-v2' | 'noteink-v1'): string {
  return format === 'noteink-v1' ? '.noteink' : '.ink';
}

/**
 * TASK-214 (task 3) — per-page layer sets for Hybrid PDF export.
 *
 * Every page of a PDF-seeded notebook gets its own PdfLinked background
 * reference (`pageIndex` = page index), so buildNotebookHybridPdfInput
 * embeds the correct original PDF page per notebook page instead of
 * exporting non-active pages as blank. Pages beyond the source's page
 * count (user-added blank/template pages) get an empty layer set.
 *
 * The live layer state belongs to the ACTIVE page only (the engine
 * operates on one page at a time); when the live set already carries a
 * PdfLinked layer referencing the target page, it is reused so user
 * opacity/blend tweaks survive the export.
 */
export function buildNotebookExportLayersByPage(
  notebook: NotebookDocumentMeta,
  activeLayers: ReadonlyArray<LayerItem>
): LayerItem[][] {
  const pdfSource = notebook.sources.find((s) => s.kind === 'pdf');
  const pageCount = pdfSource?.pageCount ?? null;
  return notebook.pages.map((_, i) => {
    if (!pdfSource || pageCount == null || i >= pageCount) return [];
    const live = activeLayers.find(
      (l) =>
        l.type === 'pdf-linked' &&
        l.pdfLinked?.sourceId === pdfSource.id &&
        l.pdfLinked?.pageIndex === i
    );
    if (live) return [live];
    return [
      createPdfLinkedLayer({
        sourceId: pdfSource.id,
        pageIndex: i,
        renderBg: 'opaque',
      }),
    ];
  });
}