/**
 * TASK-214 — notebook metadata carrier for the Web OPFS round-trip.
 *
 * The engine always operates on ONE page at a time, so a multi-page
 * `.noteink` document is persisted as:
 *   - `doc-meta.json` / catalog `meta`  → the frontend notebook model
 *     (`NotebookDocumentMeta`: pages, sources, activePageIndex) — built by
 *     {@link buildNotebookDocMeta}, restored by {@link extractNotebookFromDocMeta};
 *   - the atomic checkpoint snapshot     → the ACTIVE page's `.ink` bytes;
 *   - `pages/<pageId>.ink`               → inactive pages' ink snapshots
 *     (written by notebook page switching, see utils/notebookPageSwitch.ts);
 *   - `sources/pdf/<sourceId>.pdf`       → ingested PDF source bytes.
 *
 * This module owns the meta shape shared by the save paths
 * (DocumentLifecycleManager web branch, recoveryService checkpoints) and the
 * reopen paths (handleOpenSavedDocument / handleProcessFile).
 */

import type { NotebookDocumentMeta } from '../../types/editor';
import { NOTEINK_FORMAT } from '../notebookModel';

export interface NotebookDocMetaInput {
  name: string;
  dimensions: { width: number; height: number; dpi?: number };
  colorMode?: string;
  /** The frontend notebook model; `null`/absent = plain canvas document. */
  notebook: NotebookDocumentMeta | null | undefined;
}

/**
 * Build the `doc-meta.json` / catalog `meta` payload for a document.
 *
 * Returns `null` for plain canvas documents (no notebook model) so callers can
 * pass the result straight into `saveDocument({ meta })` — a `null` meta keeps
 * the save path's existing-meta fallback intact.
 *
 * The payload doubles as the WelcomeScreen classification signal:
 * `mode: 'notebook'` + `pageCount` drive `inferProjectKind`, while the nested
 * `notebook` model is what the reopen path restores onto the `DocumentTab`.
 */
export function buildNotebookDocMeta(
  input: NotebookDocMetaInput
): Record<string, unknown> | null {
  const nb = input.notebook;
  if (!nb || !Array.isArray(nb.pages) || nb.pages.length === 0) return null;
  return {
    mode: 'notebook',
    format: NOTEINK_FORMAT,
    pageCount: nb.pages.length,
    notebook: nb,
    width: input.dimensions.width,
    height: input.dimensions.height,
    dpi: input.dimensions.dpi,
    fileType: '.noteink',
  };
}

/**
 * Extract (and minimally validate) the notebook model from a `doc-meta.json`
 * `meta` payload. Accepts both shapes:
 *   - the wrapper built by {@link buildNotebookDocMeta} (`meta.notebook`);
 *   - a raw `NotebookDocumentMeta` object (future `.noteink` ZIP manifests).
 *
 * Returns `null` when the meta is absent, malformed, or not a notebook —
 * callers treat that as "plain single-page document" (degraded open).
 */
export function extractNotebookFromDocMeta(meta: unknown): NotebookDocumentMeta | null {
  if (!meta || typeof meta !== 'object') return null;
  const candidate =
    'notebook' in (meta as Record<string, unknown>) &&
    (meta as Record<string, unknown>).notebook != null
      ? (meta as Record<string, unknown>).notebook
      : meta;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const nb = candidate as Partial<NotebookDocumentMeta>;
  if (nb.format !== NOTEINK_FORMAT) return null;
  if (!Array.isArray(nb.pages) || nb.pages.length === 0) return null;
  // Clamp the active page index into range (a stale/torn meta must never
  // crash the reopen path — worst case the user lands on page 1).
  const activePageIndex =
    typeof nb.activePageIndex === 'number' &&
    Number.isFinite(nb.activePageIndex) &&
    nb.activePageIndex >= 0 &&
    nb.activePageIndex < nb.pages.length
      ? Math.floor(nb.activePageIndex)
      : 0;
  return {
    format: NOTEINK_FORMAT,
    schema_version: nb.schema_version === 1 ? 1 : 1,
    name: typeof nb.name === 'string' && nb.name.trim() ? nb.name : 'Untitled',
    pages: nb.pages,
    sources: Array.isArray(nb.sources) ? nb.sources : [],
    activePageIndex,
    ...(nb.upgradedFromInk === true ? { upgradedFromInk: true } : {}),
  };
}