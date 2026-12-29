/**
 * TASK-214 Slice 3 — workspace page navigation / thumbnail chrome.
 *
 * Shown only when the document is a notebook (`.noteink` mode) or has more
 * than one page (DESIGN.md Rev. 2 §6: "the workspace chrome adapts based on
 * page count: notebooks show page navigation/thumbnails, single-page canvases
 * keep the current chrome").
 *
 * Thumbnails are schematic placeholders generated on demand (design §3.3 —
 * previews are never stored in the container). Page switching updates the
 * frontend notebook model; the engine always operates on one page at a time,
 * so deep engine page-swap wiring lands with the storage slices.
 */

import React from 'react';
import { ChevronLeft, FileDown, FilePlus, FileText } from 'lucide-react';
import type { NoteinkPageMeta, NotebookDocumentMeta } from '../types/editor';
import { useI18n } from '../i18n';

export interface NotebookPageNavProps {
  notebook: NotebookDocumentMeta | null;
  /** Caller-computed visibility: pageCount > 1 || notebook mode. */
  visible: boolean;
  onSelectPage?: (index: number) => void;
  onAddPage?: () => void;
  /**
   * Continuous Scroll — index of the page the viewport is currently anchored
   * to (resolved with hysteresis while panning). When provided and valid, the
   * nav indicator/counter follow the ANCHOR page (not `activePageIndex`), so
   * panning across pages updates the indicator without resetting the camera.
   * Clicks still call `onSelectPage(index)` (seamless active-page handoff).
   */
  anchorPageIndex?: number | null;
  /**
   * TASK-214 — Hybrid PDF export action. Provided only when the document is
   * a notebook or has PdfLinked layers (caller-computed); absent = hidden.
   */
  onExportPdf?: () => void;
  /** Optional trailing badge (e.g. the linked-PDF source badge). */
  badge?: React.ReactNode;
  className?: string;
}

/** Schematic template preview (blank / grid / ruled / dot) via CSS backgrounds. */
function templateBackground(template: NoteinkPageMeta['template']): React.CSSProperties {
  switch (template) {
    case 'grid':
      return {
        backgroundImage:
          'linear-gradient(to right, rgba(128,128,128,0.35) 1px, transparent 1px), linear-gradient(to bottom, rgba(128,128,128,0.35) 1px, transparent 1px)',
        backgroundSize: '6px 6px',
      };
    case 'ruled':
      return {
        backgroundImage:
          'repeating-linear-gradient(to bottom, rgba(128,128,128,0.4) 0px, rgba(128,128,128,0.4) 1px, transparent 1px, transparent 7px)',
      };
    case 'dot':
      return {
        backgroundImage: 'radial-gradient(rgba(128,128,128,0.5) 1px, transparent 1px)',
        backgroundSize: '6px 6px',
      };
    default:
      return {};
  }
}

export const NotebookPageNav: React.FC<NotebookPageNavProps> = ({
  notebook,
  visible,
  onSelectPage,
  onAddPage,
  anchorPageIndex,
  onExportPdf,
  badge,
  className = '',
}) => {
  const { t } = useI18n();

  if (!visible || !notebook || !Array.isArray(notebook.pages) || notebook.pages.length === 0) {
    return null;
  }

  const pages = notebook.pages;
  const activeIndex = Math.max(
    0,
    Math.min(pages.length - 1, notebook.activePageIndex ?? 0)
  );
  // Continuous Scroll: the indicator follows the pan-resolved anchor page when
  // the caller provides one; otherwise it tracks the active page (legacy).
  const indicatorIndex =
    typeof anchorPageIndex === 'number' &&
    Number.isFinite(anchorPageIndex) &&
    anchorPageIndex >= 0 &&
    anchorPageIndex < pages.length
      ? Math.floor(anchorPageIndex)
      : activeIndex;

  return (
    <div
      data-testid="notebook-page-nav"
      data-page-count={pages.length}
      data-active-page={indicatorIndex}
      className={`relative z-20 flex flex-wrap items-center gap-1.5 px-2 py-1.5 bg-ui-header border-t border-ui-subtle shrink-0 ${className}`}
      role="navigation"
      aria-label={t('Notebook pages')}
    >
      <button
        type="button"
        data-testid="notebook-page-prev"
        disabled={activeIndex <= 0}
        onClick={() => onSelectPage?.(activeIndex - 1)}
        title={t('Previous Page')}
        aria-label={t('Previous Page')}
        className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
      >
        <ChevronLeft className="w-3.5 h-3.5" />
      </button>

      <div
        className="flex items-center gap-1.5 overflow-x-auto flex-1 min-w-0 py-0.5"
        data-testid="notebook-page-thumbnails"
      >
        {pages.map((page, index) => {
          const isActive = index === indicatorIndex;
          const ratio =
            page.dimensions && page.dimensions.height > 0
              ? page.dimensions.width / page.dimensions.height
              : 1;
          return (
            <button
              key={page.id}
              type="button"
              data-testid={`notebook-page-thumb-${index}`}
              data-page-id={page.id}
              data-active={isActive ? 'true' : 'false'}
              aria-current={isActive ? 'page' : undefined}
              aria-label={t('Page {number}', { number: index + 1 })}
              title={t('Page {number}', { number: index + 1 })}
              onClick={() => onSelectPage?.(index)}
              className={`relative shrink-0 rounded-ui-xs border transition-colors cursor-pointer flex flex-col items-center justify-center gap-0.5 ${
                isActive
                  ? 'border-ui-accent bg-ui-accent-subtle'
                  : 'border-ui-subtle bg-ui-input/60 hover:border-ui-default'
              }`}
              style={{ width: 34, height: Math.round(34 / Math.max(0.2, Math.min(5, ratio))) + 12 }}
            >
              <span
                aria-hidden="true"
                className="rounded-[1.5px] bg-ui-elevated/90 border border-ui-strong/60"
                style={{
                  width: 22,
                  height: Math.round(22 / Math.max(0.2, Math.min(5, ratio))),
                  ...templateBackground(page.template),
                }}
              />
              <span className="text-[8px] font-ui-mono tabular-nums text-ui-muted leading-none">
                {index + 1}
              </span>
            </button>
          );
        })}
      </div>

      <span className="text-[9.5px] font-ui-mono tabular-nums text-ui-muted shrink-0 px-1">
        {t('{current} / {total}', { current: indicatorIndex + 1, total: pages.length })}
      </span>

      {badge}

      {onAddPage && (
        <button
          type="button"
          data-testid="notebook-add-page"
          onClick={onAddPage}
          title={t('Add Page')}
          aria-label={t('Add Page')}
          className="w-6 h-6 rounded-ui-xs flex items-center justify-center text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer shrink-0"
        >
          <FilePlus className="w-3.5 h-3.5" />
        </button>
      )}

      {onExportPdf && (
        <button
          type="button"
          data-testid="notebook-export-pdf"
          onClick={onExportPdf}
          title={t('Export Hybrid PDF')}
          aria-label={t('Export PDF')}
          className="h-6 px-1.5 rounded-ui-xs flex items-center gap-1 text-[10px] font-medium text-ui-muted hover:text-ui-primary hover:bg-ui-control-hover transition-colors cursor-pointer shrink-0 border border-ui-subtle bg-ui-input/60"
        >
          <FileDown className="w-3 h-3" />
          <span>{t('Export PDF')}</span>
        </button>
      )}
    </div>
  );
};

/**
 * Small badge shown in the notebook chrome when the document references an
 * ingested PDF source (metadata-only link, never a copy — DESIGN.md §1.1).
 */
export const NotebookSourceBadge: React.FC<{
  notebook: NotebookDocumentMeta | null;
}> = ({ notebook }) => {
  const { t } = useI18n();
  if (!notebook || !Array.isArray(notebook.sources) || notebook.sources.length === 0) {
    return null;
  }
  const source = notebook.sources[0];
  return (
    <span
      data-testid="notebook-source-badge"
      data-source-id={source.id}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-ui-xs bg-ui-input border border-ui-subtle text-[9.5px] text-ui-muted"
      title={t('Linked PDF source: {name}', { name: source.title || source.id })}
    >
      <FileText className="w-2.5 h-2.5" />
      <span className="max-w-[120px] truncate">{source.title || source.id}</span>
      {typeof source.pageCount === 'number' && (
        <span className="font-ui-mono tabular-nums">{source.pageCount}p</span>
      )}
    </span>
  );
};