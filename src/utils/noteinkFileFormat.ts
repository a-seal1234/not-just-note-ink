/**
 * TASK-214 — `.noteink` (`noteink-v1`) ZIP container detection for the web
 * open path.
 *
 * A `.noteink` archive is a ZIP whose root `manifest.json` carries
 * `format: "noteink-v1"` plus the page/source manifests (see
 * crates/ink-engine/src/io/ink_format.rs `NoteinkManifest`). The OPFS
 * round-trip does NOT use this module — notebook state there rides
 * `doc-meta.json` + `pages/*.ink` + `sources/pdf/*` (see
 * webStorage/notebookMeta.ts). This module covers the file-open path:
 * detecting a notebook bundle by CONTENT (ZIP magic + manifest), so a
 * display name without the `.noteink` suffix still routes correctly.
 *
 * Per-page ink inside the archive is the Rust serializer's per-page JSON
 * (`layers/<pageId>.json`), which the web engine cannot open directly (the
 * native `parse_noteink_document` path is not wired to WASM). When such an
 * archive is detected we restore the notebook model and look for an
 * engine-openable active-page snapshot (`pages/<pageId>.ink`, the OPFS
 * convention); without one the detection degrades to `null` and the generic
 * opener reports the file as unsupported instead of silently opening blank.
 */

import { unzipSync } from 'fflate';
import type { NoteinkSourceMeta, NotebookDocumentMeta } from '../types/editor';
import { NOTEINK_FORMAT, sanitizeNoteinkPageTemplate } from './notebookModel';

/** Upper bound for the manifest probe (a manifest is never large). */
const MANIFEST_PROBE_MAX_BYTES = 4 * 1024 * 1024;

export interface NoteinkFilePayload {
  /** Restored frontend notebook model (pages/sources/activePageIndex). */
  notebook: NotebookDocumentMeta;
  /**
   * Engine-openable `.ink` v2 bytes for the active page, when the archive
   * carries them under the OPFS `pages/<pageId>.ink` convention. `null` when
   * the archive only has the Rust per-page JSON (web engine cannot open it).
   */
  activePageInk: Uint8Array | null;
  /** `sourceId` → raw PDF bytes for every `sources/pdf/*` entry found. */
  pdfSources: Record<string, Uint8Array>;
}

function isZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  );
}

/** Extensions the generic opener already handles — never probe those. */
const KNOWN_DOC_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ink',
  '.noteink',
  '.inkb',
  '.psd',
  '.psb',
  '.clip',
  '.csp',
  '.lip',
  '.sut',
  '.sora',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.gif',
  '.svg',
  '.pdf',
  '.cls',
  '.glb',
  '.gltf',
  '.obj',
]);

function getExtensionLower(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot < 0 || dot === filename.length - 1) return '';
  return filename.slice(dot).toLowerCase();
}

interface NoteinkManifestJson {
  format?: unknown;
  schema_version?: unknown;
  name?: unknown;
  pages?: unknown;
  sources?: unknown;
  last_mode?: unknown;
}

function parseNoteinkManifest(entries: Record<string, Uint8Array>): {
  manifest: NoteinkManifestJson;
  notebook: NotebookDocumentMeta;
} | null {
  const manifestBytes = entries['manifest.json'];
  if (!manifestBytes || manifestBytes.byteLength === 0) return null;
  let manifest: NoteinkManifestJson;
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as NoteinkManifestJson;
  } catch {
    return null;
  }
  if (!manifest || manifest.format !== NOTEINK_FORMAT) return null;
  if (!Array.isArray(manifest.pages) || manifest.pages.length === 0) return null;

  const pages = manifest.pages
    .filter(
      (p): p is { id: string; dimensions: { width: number; height: number; dpi?: number }; ink: string; template?: string } =>
        Boolean(p) &&
        typeof p === 'object' &&
        typeof (p as { id?: unknown }).id === 'string' &&
        Boolean((p as { dimensions?: unknown }).dimensions)
    )
    .map((p) => ({
      id: p.id,
      dimensions: {
        width: Number(p.dimensions?.width) || 0,
        height: Number(p.dimensions?.height) || 0,
        ...(typeof p.dimensions?.dpi === 'number' ? { dpi: p.dimensions.dpi } : {}),
      },
      ink: typeof p.ink === 'string' ? p.ink : '',
      template: sanitizeNoteinkPageTemplate(p.template),
    }));
  if (pages.length === 0) return null;

  const sources: NoteinkSourceMeta[] = Array.isArray(manifest.sources)
    ? manifest.sources
        .filter(
          (s): s is Record<string, unknown> =>
            Boolean(s) && typeof s === 'object' && !Array.isArray(s)
        )
        .filter((s) => s.kind === 'pdf' && typeof s.id === 'string')
        .map((s) => ({
          id: s.id as string,
          kind: 'pdf' as const,
          path: typeof s.path === 'string' ? s.path : '',
          ...(typeof s.sha256 === 'string' ? { sha256: s.sha256 } : {}),
          ...(typeof s.pageCount === 'number' ? { pageCount: s.pageCount } : {}),
          ...(typeof s.title === 'string' ? { title: s.title } : {}),
        }))
    : [];

  const notebook: NotebookDocumentMeta = {
    format: NOTEINK_FORMAT,
    schema_version: 1,
    name: typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name : 'Untitled',
    pages,
    sources,
    activePageIndex: 0,
  };
  return { manifest, notebook };
}

/**
 * Detect a `.noteink` notebook bundle in `file`.
 *
 * Gate: the `.noteink` extension always probes; otherwise only ZIP-magic
 * files with an UNKNOWN extension are probed (`.ink`/`.psd`/rasters are
 * known container formats and must never be misrouted). Returns `null` for
 * anything that is not a valid `noteink-v1` archive.
 */
export async function detectNoteinkFile(file: File): Promise<NoteinkFilePayload | null> {
  try {
    const ext = getExtensionLower(file.name);
    if (ext !== '.noteink') {
      if (KNOWN_DOC_EXTENSIONS.has(ext)) return null;
      // Unknown extension — cheap magic probe before materializing the file.
      const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
      if (!isZipMagic(head)) return null;
    }
    if (file.size > 512 * 1024 * 1024) return null; // sanity cap

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!isZipMagic(bytes)) return null;

    // Two-pass: manifest first (small), then only the entries we need.
    const manifestEntries = unzipSync(bytes, {
      filter: (f) => f.name === 'manifest.json' && f.originalSize <= MANIFEST_PROBE_MAX_BYTES,
    });
    const parsed = parseNoteinkManifest(manifestEntries);
    if (!parsed) return null;
    const { notebook } = parsed;

    // PDF sources (metadata + bytes when bundled).
    const pdfSources: Record<string, Uint8Array> = {};
    const sourceEntries = unzipSync(bytes, {
      filter: (f) => f.name.startsWith('sources/pdf/') && f.name.endsWith('.pdf'),
    });
    for (const [name, entryBytes] of Object.entries(sourceEntries)) {
      const sourceId = name.slice('sources/pdf/'.length, -'.pdf'.length);
      if (sourceId) pdfSources[sourceId] = entryBytes;
    }

    // Active page ink: prefer an engine-openable `pages/<pageId>.ink`
    // snapshot (OPFS convention); the Rust per-page JSON cannot be opened
    // by the web engine, so fall back to null (graceful degradation).
    const activePage = notebook.pages[notebook.activePageIndex] ?? notebook.pages[0];
    let activePageInk: Uint8Array | null = null;
    if (activePage?.id) {
      const inkEntries = unzipSync(bytes, {
        filter: (f) => f.name === `pages/${activePage.id}.ink`,
      });
      const inkEntry = inkEntries[`pages/${activePage.id}.ink`];
      if (inkEntry && inkEntry.byteLength > 0) activePageInk = inkEntry;
    }

    return { notebook, activePageInk, pdfSources };
  } catch {
    return null;
  }
}

/**
 * D4.4 — Extracts a lossless `.noteink` archive embedded in a PDF's
 * `/Names` → `/EmbeddedFiles` dictionary (written by the Hybrid PDF
 * exporter). Returns `null` when no `.noteink` attachment is found.
 */
export async function extractEmbeddedNoteink(
  pdfBytes: Uint8Array
): Promise<Uint8Array | null> {
  try {
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.load(pdfBytes.slice().buffer as ArrayBuffer, {
      throwOnInvalidObject: false,
      updateMetadata: false,
    });
    const catalog = doc.context.lookup(doc.catalog) as any;
    if (!catalog || !catalog.has('Names')) return null;
    const names = catalog.get('Names');
    if (!names || !names.asDict()) return null;
    const { PDFName } = await import('pdf-lib');
    const embeddedFiles = (names as any).lookup?.(PDFName.of('EmbeddedFiles'));
    if (!embeddedFiles) return null;
    // /EmbeddedFiles is a name tree: /Names is a flat array of [name, fileSpec] pairs.
    const nameArray = embeddedFiles.get?.('Names');
    if (!nameArray || !nameArray.asArray()) return null;
    const pairs = (nameArray as any).asArray() as any[];
    for (let i = 0; i < pairs.length - 1; i += 2) {
      const nameRef = pairs[i];
      const specRef = pairs[i + 1];
      const fileName = doc.context.lookup(nameRef);
      const nameStr = fileName?.toString?.() ?? '';
      if (nameStr.toLowerCase().endsWith('.noteink')) {
        const spec = doc.context.lookup(specRef) as any;
        const ef = spec?.get?.('EF') as any;
        const f = ef?.get?.('F') ?? spec?.get?.('F');
        const fileBytes = doc.context.lookup(f) as any;
        if (fileBytes && fileBytes.asArray()) {
          return new Uint8Array((fileBytes as any).asArray().map((b: any) => b as number));
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}