/**
 * INK-NB-VEC — Hybrid PDF export progress & cancel dialog.
 *
 * Follows the NoteinkUpgradePrompt modal pattern. Shows "Exporting page X /
 * N…" with a progress bar and a Cancel button. Cancelling aborts via the
 * caller's AbortSignal; the export service checks the signal between pages and
 * throws before writing any partial file, so a cancel is clean (no partial
 * save) and the caller surfaces a user-visible toast.
 */

import React from 'react';
import { useI18n } from '../i18n';

export interface ExportProgressDialogProps {
  open: boolean;
  /** Pages completed so far (0 = first page in flight). */
  done: number;
  /** Total pages. */
  total: number;
  onCancel: () => void;
}

export const ExportProgressDialog: React.FC<ExportProgressDialogProps> = ({
  open,
  done,
  total,
  onCancel,
}) => {
  const { t } = useI18n();

  if (!open) return null;

  const safeTotal = Math.max(1, total);
  const currentPage = Math.min(Math.max(done + 1, 1), safeTotal);
  const percent = Math.min(100, Math.round((done / safeTotal) * 100));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-progress-title"
      data-testid="export-progress-dialog"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-ui-overlay p-4"
    >
      <div className="bg-ui-panel rounded-ui-lg shadow-ui-popover border border-ui-default w-full max-w-[420px] text-xs text-ui-primary">
        {/* Header */}
        <div className="h-10 px-4 flex items-center bg-ui-header border-b border-ui-subtle">
          <h2 id="export-progress-title" className="text-xs font-medium text-ui-primary">
            {t('Export Hybrid PDF')}
          </h2>
        </div>

        {/* Body */}
        <div className="px-4 py-3 space-y-2">
          <p
            className="text-[11.5px] leading-snug text-ui-secondary"
            data-testid="export-progress-label"
          >
            {t('Exporting page {done} / {total}…', { done: currentPage, total: safeTotal })}
          </p>
          <div
            className="h-1.5 w-full rounded-full bg-ui-control overflow-hidden"
            role="progressbar"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
            data-testid="export-progress-bar"
          >
            <div
              className="h-full bg-ui-accent transition-all"
              style={{ width: `${percent}%` }}
            />
          </div>
          <p className="text-[10.5px] leading-snug text-ui-muted">
            {t('Cancelling stops after the current page; no partial file is saved.')}
          </p>
        </div>

        {/* Footer */}
        <div className="h-12 px-4 flex items-center justify-end bg-ui-header border-t border-ui-subtle">
          <button
            type="button"
            data-testid="export-progress-cancel"
            onClick={onCancel}
            className="px-3 py-1.5 rounded-ui-sm bg-ui-control hover:bg-ui-control-hover border border-ui-default text-ui-primary text-[11px] font-medium transition-colors cursor-pointer"
          >
            {t('Cancel')}
          </button>
        </div>
      </div>
    </div>
  );
};

export default ExportProgressDialog;